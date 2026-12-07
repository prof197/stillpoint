import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AgentEvalInput,
  type AnyFulfiller,
  casesOf,
  createLoop,
  type JudgmentSource,
  type LabeledCase,
  MemoryLedger,
  RunAttemptError,
  RunError,
  run,
  scoreCase,
  writeRunFiles,
} from "stillpoint";
import { writeResults } from "../replay/command.ts";
import { answersIn } from "../replay/replay.ts";
import { NoOfferError } from "./agent.ts";
import { type Budget, SpendCapError } from "./budget.ts";
import { type EvalContract, evalContract } from "./contracts.ts";
import { UnpricedModelError } from "./prices.ts";
import { describeError, ProviderError } from "./redact.ts";
import {
  type Provider,
  type Results,
  type RunResult,
  resultsSchema,
  runResultSchema,
} from "./results.ts";
import { reviewRun } from "./reviewer.ts";

/**
 * Runs agent-eval inputs through the run wrapper with each provider's fulfiller, has the
 * automated reviewer label every run that reaches review, scores each label into its cell, and
 * writes the runs' ledgers and the results. Runs go one at a time, so the budget's view of the
 * spend log is never stale.
 */

export interface AgentUnderTest {
  readonly provider: Provider;
  readonly model: string;
  readonly fulfiller: AnyFulfiller;
}

export interface HarnessOptions {
  readonly inputs: readonly AgentEvalInput[];
  readonly agents: readonly AgentUnderTest[];
  readonly budget: Budget;
  /** ISO 8601 with an offset; the loop's clock. */
  readonly now: () => string;
  /** Prefixes every run id, so ids from separate sessions never collide. */
  readonly session: string;
  /** `<dir>/<contract>/<run id>.jsonl` for each run's ledger. */
  readonly ledgersDir: string;
  /** Merged with any results already there, by run id. */
  readonly resultsFile: string;
  /**
   * Where the loop gets a judged contract's answers. Without one, an input of a judged contract
   * is refused before any run starts, rather than run and scored on its checks alone.
   */
  readonly judgment?: JudgmentSource;
  readonly log?: (line: string) => void;
}

/** Refuses inputs of a judged contract when the harness has no source to answer it. */
export function assertJudged(
  inputs: readonly AgentEvalInput[],
  judgment: JudgmentSource | undefined,
): void {
  if (judgment !== undefined) return;
  const judged = [...new Set(inputs.map((input) => input.contract))].filter(
    (name) => evalContract(name).contract.judgment !== undefined,
  );
  if (judged.length > 0) {
    throw new Error(
      `${judged.join(", ")} ${judged.length === 1 ? "has a judgment" : "have judgments"}, and the harness has no judgment source to answer ${judged.length === 1 ? "it" : "them"}`,
    );
  }
}

/** Why a run stopped short, as its result records it, or undefined if the agent is to blame. */
export function unfinishedReason(cause: unknown): string | undefined {
  if (cause instanceof SpendCapError) return "spend cap";
  if (cause instanceof UnpricedModelError) return `no price for ${cause.key}`;
  if (cause instanceof ProviderError) return `provider error: ${cause.message}`;
  if (cause instanceof NoOfferError) return undefined;
  if (cause instanceof RunError && cause.code === "invalid_offer") return undefined;
  return `harness error: ${describeError(cause)}`;
}

export async function runHarness(options: HarnessOptions): Promise<Results> {
  const { budget, log = () => {} } = options;
  assertJudged(options.inputs, options.judgment);
  const ledgers = new Map<string, MemoryLedger>();
  const results: RunResult[] = [];
  let sequence = 0;

  for (const agent of options.agents) {
    for (const input of options.inputs) {
      const entry = evalContract(input.contract);
      const { contract } = entry;
      let ledger = ledgers.get(contract.name);
      if (ledger === undefined) {
        ledger = new MemoryLedger();
        ledgers.set(contract.name, ledger);
      }
      const newRunId = () => {
        sequence += 1;
        return `${options.session}-${String(sequence).padStart(3, "0")}-${agent.provider}-${input.id}`;
      };
      const record = (runId: string, result: OneRun) => {
        const spent = budget.ofRun(runId);
        results.push(
          runResultSchema.parse({
            runId,
            contract: contract.name,
            population: result.population,
            provider: agent.provider,
            model: agent.model,
            inputId: input.id,
            right: input.right,
            ...(input.unscoredParts !== undefined && { unscoredParts: input.unscoredParts }),
            ...(input.match !== undefined && { match: input.match }),
            outcome: result.outcome,
            tokens: { input: spent.inputTokens, output: spent.outputTokens },
            costUsd: spent.costUsd,
          }),
        );
        const { outcome } = result;
        log(
          `${runId}: ${outcome.kind === "scored" ? outcome.cell : `unfinished (${outcome.reason})`}, $${spent.costUsd.toFixed(4)}`,
        );
      };

      const first = newRunId();
      const result = await runOne(ledger, entry, agent, input, first, options);
      if (result.retryable !== true || result.outcome.kind !== "unfinished") {
        record(first, result);
        continue;
      }
      // A provider that failed for a reason that may pass gets one more try, as a fresh run
      // under the same cap. Both runs keep their ledgers and their results, so replay finds a
      // result for every run file; the first says which run took its place.
      const retry = newRunId();
      record(first, {
        ...result,
        outcome: { kind: "unfinished", reason: `${result.outcome.reason}; retried as ${retry}` },
      });
      record(retry, await runOne(ledger, entry, agent, input, retry, options));
    }
  }

  for (const [name, ledger] of ledgers) await writeRunFiles(ledger, join(options.ledgersDir, name));
  return mergeResults(options.resultsFile, results);
}

type Outcome = RunResult["outcome"];

interface OneRun {
  readonly population: string;
  readonly outcome: Outcome;
  /** The run stopped on a provider failure that another try might not meet. */
  readonly retryable?: boolean;
}

async function runOne(
  ledger: MemoryLedger,
  entry: EvalContract,
  agent: AgentUnderTest,
  input: AgentEvalInput,
  runId: string,
  { now, judgment }: Pick<HarnessOptions, "now" | "judgment">,
): Promise<OneRun> {
  const { contract } = entry;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    ...(judgment !== undefined && { judgment }),
    now,
    newRunId: () => runId,
  });
  const population = async () => (await loop.getRun(runId)).population;
  try {
    await run(contract, input.input, agent.fulfiller, { api: loop });
  } catch (error) {
    if (!(error instanceof RunAttemptError)) throw error;
    const reason = unfinishedReason(error.cause);
    if (reason !== undefined) {
      return {
        population: await population(),
        outcome: { kind: "unfinished", reason },
        retryable: error.cause instanceof ProviderError && error.cause.retryable,
      };
    }
    // The agent's own failure is still its work: submitted as is, it goes to review like any
    // other. As is with a blocker counts as blocked, so it may take the run to its limit.
    for (;;) {
      const submitted = await loop.submit(runId, "as_is");
      if (submitted.result !== "blocked") break;
    }
  }

  const view = await loop.getRun(runId);
  if (view.status !== "review") {
    // At assist every run waits for review; anything else means the population moved.
    return {
      population: view.population,
      outcome: { kind: "unfinished", reason: `ended ${view.status} without review` },
    };
  }
  const options = {
    ...(input.unscoredParts !== undefined && { unscoredParts: input.unscoredParts }),
    ...(input.match !== undefined && { match: input.match }),
  };
  const reviewed = await reviewRun(loop, contract, runId, { right: input.right, ...options });
  const events = await ledger.events(runId);
  const labeled = caseOf(casesOf(events), reviewed.reviewSeq);
  const score = scoreCase(contract, labeled, input.right, {
    ...options,
    answers: answersIn(events),
  });
  return {
    population: view.population,
    outcome: {
      kind: "scored",
      reviewSeq: reviewed.reviewSeq,
      cell: score.cell,
      wrongFields: [...score.wrongFields],
      unscored: [...score.unscored],
      objections: score.objections.map((finding) => ({
        checkId: finding.checkId,
        path: [...finding.path],
      })),
      unscoredObjections: score.unscoredObjections.map((finding) => ({
        checkId: finding.checkId,
        path: [...finding.path],
      })),
      missing: [...score.missing],
    },
  };
}

function caseOf(cases: readonly LabeledCase[], reviewSeq: number): LabeledCase {
  const found = cases.find((labeled) => labeled.reviewSeq === reviewSeq);
  if (found === undefined) throw new Error(`No case for review ${reviewSeq}`);
  return found;
}

/** Contract, provider, input, then run id, in code-point order, so a rerun diffs cleanly. */
export function sortResults(runs: readonly RunResult[]): RunResult[] {
  const key = (r: RunResult) => [r.contract, r.provider, r.inputId, r.runId];
  return [...runs].sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < x.length; i++) {
      const [p, q] = [x[i] ?? "", y[i] ?? ""];
      if (p !== q) return p < q ? -1 : 1;
    }
    return 0;
  });
}

/**
 * Writes the results file with these runs added to those it holds, a rerun's replacing its own,
 * laid out by replay's writer so the file passes the lint step as written.
 */
export function mergeResults(file: string, runs: readonly RunResult[]): Results {
  const earlier = existsSync(file)
    ? resultsSchema.parse(JSON.parse(readFileSync(file, "utf8"))).runs
    : [];
  const fresh = new Set(runs.map((r) => r.runId));
  const results = resultsSchema.parse({
    runs: sortResults([...earlier.filter((r) => !fresh.has(r.runId)), ...runs]),
  });
  mkdirSync(dirname(file), { recursive: true });
  writeResults(file, results);
  return results;
}
