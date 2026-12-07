import {
  type AgentEvalInput,
  type Citation,
  createLoop,
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  JUDGMENT_MAX_TOKENS,
  judgedFields,
  judgmentRequest,
  MemoryLedger,
} from "stillpoint";
import { firstRequestBytes } from "./agent.ts";
import { inputTokenBound, SPEND_CAP_USD } from "./budget.ts";
import type { EvalContract } from "./contracts.ts";
import type { Tier } from "./fulfillers.ts";
import { NO_SUBMIT_JUDGMENT } from "./judgment.ts";
import { costOf, type PriceTable, priceKey } from "./prices.ts";
import { provenOffer } from "./proof.ts";
import type { Adapter, BaseConfig } from "./providers/adapter.ts";
import type { Provider } from "./results.ts";

/**
 * What a live run would cost, worked out with no network and no key: for each model tier,
 * provider and contract, the runs, what they're expected to cost and what they could cost at
 * worst; what judging the judged contracts' runs adds; the totals for each tier, since a live
 * run takes one; and the budget left. The expected cost rests on the assumptions below, which
 * the output states.
 */

export const EXPECTED = {
  /** Typical for English and JSON across these tokenizers. */
  bytesPerToken: 4,
  /** What each later call adds: the replies and lookup results before it. */
  historyTokensPerCall: 1_500,
  /** Per call, reasoning included. */
  outputTokensPerCall: 2_000,
} as const;

/** What a judgment call's reply is billed for: a few short answers, reasoning included. */
export const JUDGMENT_OUTPUT = {
  expectedTokens: 1_000,
  /** The judgment source caps each reply here, so no call is billed for more. */
  maxTokens: JUDGMENT_MAX_TOKENS,
} as const;

/** The most bytes JSON can spend on one UTF-16 code unit of a string: `\uXXXX`. */
const ESCAPED_UNIT_BYTES = 6;

export interface DryRunPlan {
  readonly tier: Tier;
  readonly provider: Provider;
  // biome-ignore lint/suspicious/noExplicitAny: each provider's adapter has its own config type
  readonly adapter: Adapter<any>;
  readonly config: BaseConfig;
  readonly contract: EvalContract;
  readonly inputs: readonly AgentEvalInput[];
}

export interface DryRunOptions {
  readonly plans: readonly DryRunPlan[];
  readonly prices: PriceTable;
  readonly pricesFrom: string;
  readonly spentUsd: number;
  readonly spendFrom: string;
}

interface Row {
  readonly tier: Tier;
  readonly provider: Provider;
  readonly model: string;
  readonly contract: string;
  readonly runs: number;
  readonly callsPerRun: number;
  readonly firstBytes: number;
  readonly expectedPerRun: number | undefined;
  readonly worstPerRun: number | undefined;
}

/** The judgment calls one tier's runs of a judged contract make, under every provider. */
interface JudgmentRow {
  readonly tier: Tier;
  readonly contract: string;
  /** The pinned model, as `<provider>/<id>`. */
  readonly model: string;
  readonly runs: number;
  readonly requestBytes: number;
  readonly expectedPerRun: number | undefined;
  readonly worstPerRun: number | undefined;
}

export async function dryRun(options: DryRunOptions): Promise<string> {
  const rows: Row[] = [];
  for (const plan of options.plans) rows.push(await rowOf(plan, options.prices));
  const judged = await judgmentRowsOf(options.plans, options.prices);

  const usd = (value: number | undefined, digits = 4) =>
    value === undefined ? "no price" : `$${value.toFixed(digits)}`;
  const limit = DEFAULT_BLOCKED_SUBMIT_LIMIT;
  const lines = layOut(
    [
      [
        "tier",
        "provider",
        "model",
        "contract",
        "runs",
        "calls/run",
        "first request",
        "expected/run",
        "expected",
        "worst/run",
        "worst",
      ],
      ...rows.map((row) => [
        row.tier,
        row.provider,
        row.model,
        row.contract,
        String(row.runs),
        String(row.callsPerRun),
        `${row.firstBytes.toLocaleString("en-US")} B`,
        usd(row.expectedPerRun),
        usd(times(row.expectedPerRun, row.runs), 2),
        usd(row.worstPerRun, 2),
        usd(times(row.worstPerRun, row.runs), 2),
      ]),
    ],
    4,
  );
  const judgmentLines =
    judged.length === 0
      ? []
      : [
          "",
          "Judgment, one call to the judged contract's pinned model per submit that reaches it:",
          "",
          ...layOut(
            [
              [
                "contract",
                "model",
                "tier",
                "runs",
                "calls/run",
                "request",
                "expected/run",
                "expected",
                "worst/run",
                "worst",
              ],
              ...judged.map((row) => [
                row.contract,
                row.model,
                row.tier,
                String(row.runs),
                `1 to ${limit}`,
                `${row.requestBytes.toLocaleString("en-US")} B`,
                usd(row.expectedPerRun),
                usd(times(row.expectedPerRun, row.runs), 2),
                usd(row.worstPerRun, 2),
                usd(times(row.worstPerRun, row.runs), 2),
              ]),
            ],
            3,
          ),
        ];

  const remaining = SPEND_CAP_USD - options.spentUsd;
  const totals = [...new Set(rows.map((row) => row.tier))].flatMap((tier) => {
    const ofTier = rows.filter((row) => row.tier === tier);
    const judgedOfTier = judged.filter((row) => row.tier === tier);
    const priced = [...ofTier, ...judgedOfTier].every((row) => row.expectedPerRun !== undefined);
    const runs = ofTier.reduce((sum, row) => sum + row.runs, 0);
    const sum = (of: readonly (Row | JudgmentRow)[], per: "expectedPerRun" | "worstPerRun") =>
      of.reduce((total, row) => total + (times(row[per], row.runs) ?? 0), 0);
    const agents = { expected: sum(ofTier, "expectedPerRun"), worst: sum(ofTier, "worstPerRun") };
    const judgment = {
      expected: sum(judgedOfTier, "expectedPerRun"),
      worst: sum(judgedOfTier, "worstPerRun"),
    };
    const expected = agents.expected + judgment.expected;
    const worst = agents.worst + judgment.worst;
    return [
      `Total, ${tier} tier: ${runs} runs, expected ${usd(expected, 2)}${priced ? "" : " for the priced models"}, worst case ${usd(worst, 2)}.`,
      ...(judgedOfTier.length > 0
        ? [
            `  The agents: expected ${usd(agents.expected, 2)}, worst case ${usd(agents.worst, 2)}. The judgment: expected ${usd(judgment.expected, 2)}, worst case ${usd(judgment.worst, 2)}.`,
          ]
        : []),
      ...(expected > remaining
        ? [
            `  The ${tier} tier's expected cost is more than the budget left: it would stop at the cap.`,
          ]
        : []),
    ];
  });
  const unpriced = [
    ...new Set([
      ...rows
        .filter((row) => row.expectedPerRun === undefined)
        .map((row) => priceKey(row.provider, row.model)),
      ...judged.filter((row) => row.expectedPerRun === undefined).map((row) => row.model),
    ]),
  ];
  const sizes = [
    ...new Map(
      options.plans
        .filter((plan) => plan.contract.contract.judgment !== undefined)
        .map(({ contract }) => [
          contract.contract.name,
          `${contract.contract.name}: ${Object.entries(contract.judgedSizes ?? {})
            .map(([field, size]) => `${field} at ${size.toLocaleString("en-US")} characters`)
            .join(", ")}`,
        ]),
    ).values(),
  ];

  return [
    "Agent-eval dry run: nothing is sent and no key is read.",
    `Prices from ${options.pricesFrom}; spend so far from ${options.spendFrom}.`,
    "",
    ...lines,
    ...judgmentLines,
    "",
    ...totals,
    "A live run takes one tier (--tier), so each tier's total is what that run would cost.",
    `Budget: $${options.spentUsd.toFixed(4)} spent of the $${SPEND_CAP_USD.toFixed(2)} cap, $${remaining.toFixed(4)} remaining.`,
    ...unpriced.map((key) => `No price for ${key}: --live refuses it until prices.json has one.`),
    "",
    "Expected cost assumes, per run: one attempt, with one model call per lookup the contract has",
    `and one for the offer; each call's input is the first request's bytes / ${EXPECTED.bytesPerToken} plus`,
    `${EXPECTED.historyTokensPerCall.toLocaleString("en-US")} tokens for each call before it; and ${EXPECTED.outputTokensPerCall.toLocaleString("en-US")} output tokens per call, reasoning included.`,
    `Worst case assumes, per run: maxTurns calls in each of ${limit} attempts, each sending a`,
    "body of maxRequestBytes (billed as twice its bytes plus 8,192 tokens) and billing its full output bound.",
    ...(judged.length === 0
      ? []
      : [
          "Judgment assumes, per run of a judged contract: one call when expected, and at worst one for",
          `each submit up to the blocked-submit limit of ${limit}. Each request holds every source the input's`,
          `lookups return and the judged fields at their size: ${sizes.join("; ")}.`,
          `A call's input is the request's bytes / ${EXPECTED.bytesPerToken} when expected; at worst every character of a judged`,
          "field takes six bytes, billed as twice the request's bytes plus 8,192 tokens. Its output is",
          `${JUDGMENT_OUTPUT.expectedTokens.toLocaleString("en-US")} tokens when expected, and at worst ${JUDGMENT_OUTPUT.maxTokens.toLocaleString("en-US")}, the cap a judgment reply is held to.`,
        ]),
    "A run left unfinished by a provider error is retried once, which can add one more run's cost.",
    "Before every live call the harness refuses it if the spend so far plus that call's worst case could pass the cap.",
  ].join("\n");
}

/** Columns padded to their widest cell, numbers to the right from `firstNumeric` on. */
function layOut(table: readonly (readonly string[])[], firstNumeric: number): string[] {
  const widths =
    table[0]?.map((_, column) => Math.max(...table.map((line) => line[column]?.length ?? 0))) ?? [];
  return table.map((line) =>
    line
      .map((cell, column) =>
        column >= firstNumeric
          ? cell.padStart(widths[column] ?? 0)
          : cell.padEnd(widths[column] ?? 0),
      )
      .join("  ")
      .trimEnd(),
  );
}

async function rowOf(plan: DryRunPlan, prices: PriceTable): Promise<Row> {
  const { contract } = plan.contract;
  const { config, adapter } = plan;
  const sample = plan.inputs[0];
  let firstBytes = 0;
  if (sample !== undefined) {
    const loop = createLoop({
      ledger: new MemoryLedger(),
      contracts: [contract],
      judgment: NO_SUBMIT_JUDGMENT,
      now: () => "2026-01-01T00:00:00Z",
      newRunId: () => "dry-run",
    });
    const started = await loop.startRun(contract.name, sample.input);
    firstBytes = firstRequestBytes(
      adapter,
      config,
      contract,
      started,
      contract.input.parse(sample.input),
    );
  }
  const callsPerRun = contract.lookups.length + 1;
  const price = prices.models[priceKey(plan.provider, config.model)];
  const base = {
    tier: plan.tier,
    provider: plan.provider,
    model: config.model,
    contract: contract.name,
    runs: plan.inputs.length,
    callsPerRun,
    firstBytes,
  };
  if (price === undefined) return { ...base, expectedPerRun: undefined, worstPerRun: undefined };

  let expectedPerRun = 0;
  for (let call = 0; call < callsPerRun; call++) {
    const input =
      Math.ceil(firstBytes / EXPECTED.bytesPerToken) + call * EXPECTED.historyTokensPerCall;
    expectedPerRun += costOf(price, { input, output: EXPECTED.outputTokensPerCall });
  }
  const worstPerCall = costOf(price, {
    input: inputTokenBound(config.maxRequestBytes),
    output: adapter.outputBound(config),
  });
  const worstPerRun = worstPerCall * config.maxTurns * DEFAULT_BLOCKED_SUBMIT_LIMIT;
  return { ...base, expectedPerRun, worstPerRun };
}

/** One row for each tier and judged contract, counting its runs under every provider. */
async function judgmentRowsOf(
  plans: readonly DryRunPlan[],
  prices: PriceTable,
): Promise<JudgmentRow[]> {
  const rows: JudgmentRow[] = [];
  const bytes = new Map<string, { typical: number; bound: number }>();
  for (const plan of plans) {
    const { contract } = plan.contract;
    const judgment = contract.judgment;
    if (judgment === undefined) continue;
    const at = rows.findIndex((row) => row.tier === plan.tier && row.contract === contract.name);
    const earlier = rows[at];
    if (earlier !== undefined) {
      rows[at] = { ...earlier, runs: earlier.runs + plan.inputs.length };
      continue;
    }
    // Every plan of a contract reads the same inputs file, so its largest request is the same.
    const allInputs = plans
      .filter((other) => other.contract.contract.name === contract.name)
      .flatMap((other) => other.inputs);
    const size = bytes.get(contract.name) ?? (await judgmentRequestBytes(plan.contract, allInputs));
    bytes.set(contract.name, size);
    const model = `${judgment.model.provider}/${judgment.model.id}`;
    const price = prices.models[model];
    const base = {
      tier: plan.tier,
      contract: contract.name,
      model,
      runs: plan.inputs.length,
      requestBytes: size.typical,
    };
    if (price === undefined) {
      rows.push({ ...base, expectedPerRun: undefined, worstPerRun: undefined });
      continue;
    }
    const expectedPerRun = costOf(price, {
      input: Math.ceil(size.typical / EXPECTED.bytesPerToken),
      output: JUDGMENT_OUTPUT.expectedTokens,
    });
    const worstPerCall = costOf(price, {
      input: inputTokenBound(size.bound),
      output: JUDGMENT_OUTPUT.maxTokens,
    });
    rows.push({
      ...base,
      expectedPerRun,
      worstPerRun: worstPerCall * DEFAULT_BLOCKED_SUBMIT_LIMIT,
    });
  }
  return rows;
}

/**
 * The largest judgment request a judged contract's inputs can make, in bytes of JSON: each
 * judged field holds its declared size in characters and cites every source the input's lookups
 * record, since a request carries the sources its judged fields cite. `typical` writes each
 * character as one byte; `bound` lets each take the most bytes JSON can spend on one.
 */
export async function judgmentRequestBytes(
  entry: EvalContract,
  inputs: readonly AgentEvalInput[],
): Promise<{ typical: number; bound: number }> {
  const { contract } = entry;
  const fields = judgedFields(contract);
  const sizes = fields.map((field) => {
    const size = entry.judgedSizes?.[field];
    if (size === undefined) {
      throw new Error(
        `${contract.name}: the judged field "${field}" has no size in judgedSizes to bound its judgment's requests by`,
      );
    }
    return [field, size] as const;
  });
  const values = Object.fromEntries(sizes.map(([field, size]) => [field, "x".repeat(size)]));
  let typical = 0;
  for (const input of inputs) {
    const { run } = await provenOffer(contract, input);
    const cites: Citation[] = run.sources.map((source) => ({ source: source.id }));
    const citations = Object.fromEntries(fields.map((field) => [field, cites]));
    const request = judgmentRequest(contract, { values, citations }, run);
    typical = Math.max(typical, Buffer.byteLength(JSON.stringify(request)));
  }
  const characters = sizes.reduce((sum, [, size]) => sum + size, 0);
  return { typical, bound: typical + (ESCAPED_UNIT_BYTES - 1) * characters };
}

function times(value: number | undefined, by: number): number | undefined {
  return value === undefined ? undefined : value * by;
}
