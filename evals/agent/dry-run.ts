import {
  type AgentEvalInput,
  createLoop,
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  MemoryLedger,
} from "stillpoint";
import { firstRequestBytes } from "./agent.ts";
import { inputTokenBound, SPEND_CAP_USD } from "./budget.ts";
import type { EvalContract } from "./contracts.ts";
import type { Tier } from "./fulfillers.ts";
import { NO_SUBMIT_JUDGMENT } from "./judgment.ts";
import { costOf, type PriceTable, priceKey } from "./prices.ts";
import type { Adapter, BaseConfig } from "./providers/adapter.ts";
import type { Provider } from "./results.ts";

/**
 * What a live run would cost, worked out with no network and no key: for each model tier,
 * provider and contract, the runs, what they're expected to cost and what they could cost at
 * worst; the totals for each tier, since a live run takes one; and the budget left. The expected
 * cost rests on the assumptions below, which the output states.
 */

export const EXPECTED = {
  /** Typical for English and JSON across these tokenizers. */
  bytesPerToken: 4,
  /** What each later call adds: the replies and lookup results before it. */
  historyTokensPerCall: 1_500,
  /** Per call, reasoning included. */
  outputTokensPerCall: 2_000,
} as const;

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

export async function dryRun(options: DryRunOptions): Promise<string> {
  const rows: Row[] = [];
  for (const plan of options.plans) rows.push(await rowOf(plan, options.prices));

  const usd = (value: number | undefined, digits = 4) =>
    value === undefined ? "no price" : `$${value.toFixed(digits)}`;
  const table = [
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
  ];
  const widths =
    table[0]?.map((_, column) => Math.max(...table.map((line) => line[column]?.length ?? 0))) ?? [];
  const numeric = new Set([4, 5, 6, 7, 8, 9, 10]);
  const lines = table.map((line) =>
    line
      .map((cell, column) =>
        numeric.has(column) ? cell.padStart(widths[column] ?? 0) : cell.padEnd(widths[column] ?? 0),
      )
      .join("  ")
      .trimEnd(),
  );

  const remaining = SPEND_CAP_USD - options.spentUsd;
  const totals = [...new Set(rows.map((row) => row.tier))].flatMap((tier) => {
    const ofTier = rows.filter((row) => row.tier === tier);
    const priced = ofTier.every((row) => row.expectedPerRun !== undefined);
    const runs = ofTier.reduce((sum, row) => sum + row.runs, 0);
    const expected = ofTier.reduce(
      (sum, row) => sum + (times(row.expectedPerRun, row.runs) ?? 0),
      0,
    );
    const worst = ofTier.reduce((sum, row) => sum + (times(row.worstPerRun, row.runs) ?? 0), 0);
    return [
      `Total, ${tier} tier: ${runs} runs, expected ${usd(expected, 2)}${priced ? "" : " for the priced models"}, worst case ${usd(worst, 2)}.`,
      ...(expected > remaining
        ? [
            `  The ${tier} tier's expected cost is more than the budget left: it would stop at the cap.`,
          ]
        : []),
    ];
  });
  const limit = DEFAULT_BLOCKED_SUBMIT_LIMIT;
  const unpriced = [
    ...new Set(
      rows
        .filter((row) => row.expectedPerRun === undefined)
        .map((row) => priceKey(row.provider, row.model)),
    ),
  ];

  return [
    "Agent-eval dry run: nothing is sent and no key is read.",
    `Prices from ${options.pricesFrom}; spend so far from ${options.spendFrom}.`,
    "",
    ...lines,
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
    "A run left unfinished by a provider error is retried once, which can add one more run's cost.",
    "Before every live call the harness refuses it if the spend so far plus that call's worst case could pass the cap.",
  ].join("\n");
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

function times(value: number | undefined, by: number): number | undefined {
  return value === undefined ? undefined : value * by;
}
