import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Automated,
  type Citation,
  canonicalJson,
  casesOf,
  createLoop,
  MemoryLedger,
  scoreCase,
  writeRunFiles,
} from "stillpoint";
import { afterEach } from "vitest";
import type { Provider, RunResult } from "../agent/results.ts";
import { type Example, loadExample } from "../load.ts";
import { scoredOutcome } from "./replay.ts";
import { NO_RUNS, NOTES_END, NOTES_START, TABLE_END, TABLE_START } from "./table.ts";

/**
 * Agent-eval runs made in-process for replay's tests, the way the harness leaves them: each run
 * filled through the loop over the expense split, reviewed by an automated reviewer against
 * known right values, its ledger written as a committed run file and its result scored with
 * `scoreCase`. The agent's offers are golden offers, so every value is one the checks have
 * already been held to; no model is called.
 */

export const KNOWN_VALUES: Automated = { kind: "automated", name: "known-values" };
export type Values = RunResult["right"];
const AT = "2026-06-01T09:00:00Z";
const EXPENSE_SPLIT = fileURLToPath(new URL("../../examples/expense-split/", import.meta.url));

export interface EvalRuns {
  readonly example: Example;
  readonly ledgersDir: string;
  readonly resultsFile: string;
  readonly readmeFile: string;
  readonly outcomesFile: string;
  readonly results: readonly RunResult[];
}

/** One scripted agent: the golden offer it makes, who it passes for, and the values it's held to. */
export interface Play {
  readonly runId: string;
  readonly provider: Provider;
  readonly model: string;
  readonly costUsd: number;
  /** The golden offer the agent makes; absent for a run that stops before it offers. */
  readonly golden?: string;
  /** Why a run without an offer stopped. */
  readonly reason?: string;
  /** Text supplied with the offer, cited on transfers, so replay must rebuild supplied sources. */
  readonly note?: string;
  readonly fixture: string;
  readonly right: Values;
  /** Parts of a scored list's items the run isn't scored on, as `items.task`. */
  readonly unscoredParts?: readonly string[];
  /**
   * Whether the known-values reviewer approves the agent's offer or corrects it to the right
   * values; by default it approves only when every scored field matches whole.
   */
  readonly approve?: boolean;
}

// Another way to settle trip-002 in three transfers. An agent offering the golden transfers
// passes every check yet differs from these known values: passed the checks, still wrong.
const OTHER_TRANSFERS = [
  { from: "bravo", to: "alpha", cents: 1641 },
  { from: "bravo", to: "delta", cents: 3051 },
  { from: "charlie", to: "delta", cents: 3091 },
];

/**
 * Seven runs written under `root` as `ledgers/`, `results.json` and a README whose table still
 * says no runs are recorded: one in each cell, a provider error the harness retried and the
 * retry that finished with a field unscored, and one stopped at the spend cap.
 */
export async function writeEvalRuns(root: string): Promise<EvalRuns> {
  const example = await loadExample(EXPENSE_SPLIT);
  const values = (id: string) => valuesOf(example, id);
  const uneven = values("settled-uneven-split");
  const nothingOwed = values("settled-nothing-owed");
  const plays: Play[] = [
    {
      runId: "run-001",
      provider: "anthropic",
      model: "model-a",
      costUsd: 0.25,
      golden: "settled-uneven-split",
      note: "Receipts read from the trip's record.",
      fixture: "trip-002",
      right: uneven,
    },
    {
      runId: "run-002",
      provider: "anthropic",
      model: "model-a",
      costUsd: 0.25,
      golden: "settled-uneven-split",
      fixture: "trip-002",
      right: { ...uneven, transfers: OTHER_TRANSFERS },
    },
    {
      runId: "run-003",
      provider: "openai",
      model: "model-b",
      costUsd: 0.5,
      golden: "review-too-many-transfers",
      fixture: "trip-001",
      right: values("review-too-many-transfers"),
    },
    {
      runId: "run-004",
      provider: "openai",
      model: "model-b",
      costUsd: 0.5,
      golden: "blocked-balances-off-by-a-cent",
      fixture: "trip-001",
      right: values("settled-even-split"),
    },
    {
      runId: "run-005",
      provider: "openai",
      model: "model-b",
      costUsd: 0.1,
      reason: "provider error: HTTP 500",
      fixture: "trip-003",
      right: { balances: nothingOwed.balances ?? {} },
    },
    // The harness's retry of run-005, which finishes. Its known values hold only the balances,
    // so transfers go unscored.
    {
      runId: "run-006",
      provider: "openai",
      model: "model-b",
      costUsd: 0.25,
      golden: "settled-nothing-owed",
      fixture: "trip-003",
      right: { balances: nothingOwed.balances ?? {} },
    },
    {
      runId: "run-007",
      provider: "anthropic",
      model: "model-a",
      costUsd: 0.05,
      reason: "spend cap reached",
      fixture: "trip-003",
      right: nothingOwed,
    },
  ];

  const { ledger, results } = await playRuns(example, plays);
  const ledgersDir = join(root, "ledgers");
  await writeRunFiles(ledger, join(ledgersDir, example.contract.name));
  const resultsFile = join(root, "results.json");
  writeFileSync(resultsFile, `${JSON.stringify({ runs: results }, null, 2)}\n`);
  const readmeFile = join(root, "README.md");
  writeFileSync(readmeFile, `# Results\n\n${TABLE_START}\n${NO_RUNS}\n${TABLE_END}\n`);
  const outcomesFile = join(root, "outcomes.md");
  writeFileSync(outcomesFile, `# Outcomes\n\n${NOTES_START}\n\n${NOTES_END}\n`);
  return { example, ledgersDir, resultsFile, readmeFile, outcomesFile, results };
}

/**
 * Fills each play's run through the loop over one example, in order, and scores every reviewed
 * case as the harness does.
 */
export async function playRuns(
  example: Example,
  plays: readonly Play[],
): Promise<{ ledger: MemoryLedger; results: RunResult[] }> {
  const ledger = new MemoryLedger();
  const runIds = plays.map((play) => play.runId);
  const api = createLoop({
    ledger,
    contracts: [example.contract],
    now: () => AT,
    newRunId: () => runIds.shift() ?? "run-extra",
  });

  const results: RunResult[] = [];
  for (const play of plays) {
    const fixture = example.fixtures.get(play.fixture);
    if (fixture === undefined) throw new Error(`No fixture ${play.fixture}`);
    const { runId } = await api.startRun(example.contract.name, fixture.input, {
      label: `${play.provider}/${play.model}`,
    });
    const sourceIds = new Map<string, string>();
    for (const call of fixture.lookups) {
      sourceIds.set(call.source, (await api.lookup(runId, call.lookup, call.args)).sourceId);
    }
    const events = () => ledger.events(runId);
    const [start] = await events();
    const base = {
      runId,
      contract: example.contract.name,
      population: start?.type === "run_started" ? start.population : "",
      provider: play.provider,
      model: play.model,
      inputId: play.fixture,
      right: play.right,
      ...(play.unscoredParts === undefined ? {} : { unscoredParts: [...play.unscoredParts] }),
      tokens: { input: 1000, output: 200 },
      costUsd: play.costUsd,
    };
    if (play.golden === undefined) {
      results.push({
        ...base,
        outcome: { kind: "unfinished", reason: play.reason ?? "provider error: HTTP 500" },
      });
      continue;
    }

    const { offer } = goldenOf(example, play.golden);
    const citations: Record<string, Citation[]> = Object.fromEntries(
      Object.entries(offer.citations).map(([field, list]) => [
        field,
        list.map(({ source, at }) => ({
          source: sourceIds.get(source) ?? source,
          ...(at === undefined ? {} : { at }),
        })),
      ]),
    );
    if (play.note !== undefined) citations.transfers?.push({ source: "note-1" });
    const offered = await api.offer(runId, {
      values: valuesOf(example, play.golden),
      citations,
      supplied: play.note === undefined ? [] : [{ id: "note-1", text: play.note }],
    });
    // Submits until a person is needed: at once at assist, or once blocked submits run out.
    while ((await api.submit(runId, "complete")).result === "blocked");
    // The known values cover only the fields they hold; the rest go unscored and unreviewed.
    const agentValues = valuesOf(example, play.golden);
    const matches = Object.entries(play.right).every(
      ([field, value]) => canonicalJson(agentValues[field]) === canonicalJson(value),
    );
    if (play.approve ?? matches) {
      await api.approve(runId, { by: KNOWN_VALUES, offerSeq: offered.offerSeq });
    } else {
      await api.correct(runId, { by: KNOWN_VALUES, values: play.right });
    }
    const labeled = casesOf(await events()).at(-1);
    if (labeled === undefined) throw new Error(`${runId} was never reviewed`);
    results.push({
      ...base,
      outcome: scoredOutcome(
        labeled.reviewSeq,
        scoreCase(
          example.contract,
          labeled,
          play.right,
          play.unscoredParts === undefined ? {} : { unscoredParts: play.unscoredParts },
        ),
      ),
    });
  }

  return { ledger, results };
}

/** A golden offer's values, read from JSON, so every value is JSON. */
export function valuesOf(example: Example, id: string): Values {
  return goldenOf(example, id).offer.values as Values;
}

function goldenOf(example: Example, id: string) {
  const found = example.golden.find((golden) => golden.id === id);
  if (found === undefined) throw new Error(`No golden offer ${id}`);
  return found.golden;
}

/** For a test file: makes a fresh temp dir on each call, and removes every one after its test. */
export function tempDirs(): () => string {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), "stillpoint-replay-"));
    dirs.push(dir);
    return dir;
  };
}

/**
 * For a test file: a builder that writes fresh runs to a temp dir on each call, so a test may
 * change or delete its files.
 */
export function tempEvalRuns(): () => Promise<EvalRuns> {
  const tempDir = tempDirs();
  return () => writeEvalRuns(tempDir());
}
