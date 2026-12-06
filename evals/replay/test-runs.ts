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
import { NO_RUNS, TABLE_END, TABLE_START } from "./table.ts";

/**
 * Agent-eval runs made in-process for replay's tests, the way the harness leaves them: each run
 * filled through the loop over the expense split, reviewed by an automated reviewer against
 * known right values, its ledger written as a committed run file and its result scored with
 * `scoreCase`. The agent's offers are golden offers, so every value is one the checks have
 * already been held to; no model is called.
 */

export const KNOWN_VALUES: Automated = { kind: "automated", name: "known-values" };
type Values = RunResult["right"];
const AT = "2026-06-01T09:00:00Z";
const EXPENSE_SPLIT = fileURLToPath(new URL("../../examples/expense-split/", import.meta.url));

export interface EvalRuns {
  readonly example: Example;
  readonly ledgersDir: string;
  readonly resultsFile: string;
  readonly readmeFile: string;
  readonly results: readonly RunResult[];
}

/** One scripted agent: the golden offer it makes, who it passes for, and the values it's held to. */
interface Play {
  readonly runId: string;
  readonly provider: Provider;
  readonly model: string;
  readonly costUsd: number;
  /** The golden offer the agent makes; absent for a run that stops before it offers. */
  readonly golden?: string;
  /** Text supplied with the offer, cited on transfers, so replay must rebuild supplied sources. */
  readonly note?: string;
  readonly fixture: string;
  readonly right: Values;
}

// Another way to settle trip-002 in three transfers. An agent offering the golden transfers
// passes every check yet differs from these known values: wrong but valid.
const OTHER_TRANSFERS = [
  { from: "bravo", to: "alpha", cents: 1641 },
  { from: "bravo", to: "delta", cents: 3051 },
  { from: "charlie", to: "delta", cents: 3091 },
];

/**
 * Five runs, one in each cell and one unfinished, written under `root` as `ledgers/`,
 * `results.json` and a README whose table still says no runs are recorded.
 */
export async function writeEvalRuns(root: string): Promise<EvalRuns> {
  const example = await loadExample(EXPENSE_SPLIT);
  // Read from JSON files, so every value is JSON.
  const valuesOf = (id: string) => goldenOf(example, id).offer.values as Values;
  const uneven = valuesOf("settled-uneven-split");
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
      right: valuesOf("review-too-many-transfers"),
    },
    {
      runId: "run-004",
      provider: "openai",
      model: "model-b",
      costUsd: 0.5,
      golden: "blocked-balances-off-by-a-cent",
      fixture: "trip-001",
      right: valuesOf("settled-even-split"),
    },
    {
      runId: "run-005",
      provider: "openai",
      model: "model-b",
      costUsd: 0.1,
      fixture: "trip-003",
      right: valuesOf("settled-nothing-owed"),
    },
  ];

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
      tokens: { input: 1000, output: 200 },
      costUsd: play.costUsd,
    };
    if (play.golden === undefined) {
      results.push({
        ...base,
        outcome: { kind: "unfinished", reason: "The provider returned an error." },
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
      values: valuesOf(play.golden),
      citations,
      supplied: play.note === undefined ? [] : [{ id: "note-1", text: play.note }],
    });
    // Submits until a person is needed: at once at assist, or once blocked submits run out.
    while ((await api.submit(runId, "complete")).result === "blocked");
    if (canonicalJson(valuesOf(play.golden)) === canonicalJson(play.right)) {
      await api.approve(runId, { by: KNOWN_VALUES, offerSeq: offered.offerSeq });
    } else {
      await api.correct(runId, { by: KNOWN_VALUES, values: play.right });
    }
    const labeled = casesOf(await events()).at(-1);
    if (labeled === undefined) throw new Error(`${runId} was never reviewed`);
    results.push({
      ...base,
      outcome: scoredOutcome(labeled.reviewSeq, scoreCase(example.contract, labeled, play.right)),
    });
  }

  const ledgersDir = join(root, "ledgers");
  await writeRunFiles(ledger, join(ledgersDir, example.contract.name));
  const resultsFile = join(root, "results.json");
  writeFileSync(resultsFile, `${JSON.stringify({ runs: results }, null, 2)}\n`);
  const readmeFile = join(root, "README.md");
  writeFileSync(readmeFile, `# Results\n\n${TABLE_START}\n${NO_RUNS}\n${TABLE_END}\n`);
  return { example, ledgersDir, resultsFile, readmeFile, results };
}

function goldenOf(example: Example, id: string) {
  const found = example.golden.find((golden) => golden.id === id);
  if (found === undefined) throw new Error(`No golden offer ${id}`);
  return found.golden;
}

/**
 * For a test file: a builder that writes fresh runs to a temp dir on each call, so a test may
 * change or delete its files, and removes every dir after its test.
 */
export function tempEvalRuns(): () => Promise<EvalRuns> {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  return () => {
    const dir = mkdtempSync(join(tmpdir(), "stillpoint-replay-"));
    dirs.push(dir);
    return writeEvalRuns(dir);
  };
}
