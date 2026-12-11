import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AnyContract,
  type Citation,
  casesOf,
  createLoop,
  MemoryLedger,
  scoreCase,
  writeRunFiles,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import type { RunResult } from "../agent/results.ts";
import type { Example } from "../load.ts";
import { scoredOutcome } from "../replay/replay.ts";
import { KNOWN_VALUES, tempDirs, tempEvalRuns, valuesOf } from "../replay/test-runs.ts";
import { gatesCommand } from "./command.ts";
import { type Bar, compareGates, renderGates } from "./gates.ts";

const freshRuns = tempEvalRuns();
const tempDir = tempDirs();
const BAR: Bar = { minWrongFirstOffers: 20, minStoppedShare: 0.5, maxFalseAlarmShare: 0.1 };

describe("the gate comparison", () => {
  it("judges each run's first offer under each gate, by contract, provider and model", async () => {
    const runs = await freshRuns();
    const report = compareGates({ ...runs, contracts: [runs.example.contract], bar: BAR });
    // run-001 right; run-002 passed the schema, still wrong; run-003 right but flagged by a contract check;
    // run-004 wrong and blocked by a contract check; run-006 right with transfers unscored.
    expect(report.rows).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        firstOffers: 2,
        wrongAccepted: 1,
        stoppedByCitations: 0,
        stoppedByContract: 0,
        rightAccepted: 1,
        falseAlarmsByContract: 0,
      }),
      expect.objectContaining({
        provider: "openai",
        firstOffers: 3,
        schemaRefused: 0,
        wrongAccepted: 1,
        stoppedByContract: 1,
        rightAccepted: 2,
        falseAlarmsByCitations: 0,
        falseAlarmsByContract: 1,
        fixedAfterFinding: 0,
      }),
    ]);
    expect(report.total).toMatchObject({ firstOffers: 5, wrongAccepted: 2, rightAccepted: 3 });
  });

  it("says the inputs were too easy below the bar's minimum of wrong offers", async () => {
    const runs = await freshRuns();
    const report = compareGates({ ...runs, contracts: [runs.example.contract], bar: BAR });
    expect(report.verdict).toEqual({
      kind: "too_few",
      wrongAccepted: 2,
      rightAccepted: 3,
      falseAlarms: report.total.falseAlarmsByCitations + report.total.falseAlarmsByContract,
    });
    expect(renderGates(report)).toContain(
      "**Too few errors to judge; the inputs were too easy.** 2 first offers passed the schema and were still wrong",
    );
    // The schema misses are never reported without the false alarms beside them.
    expect(renderGates(report)).toMatch(
      /Beside them, the gates beyond the schema raised false alarms on \d+ of the 3 first offers that passed the schema and were right, (within|more than) the 10% the bar allows/,
    );
  });

  it("reads the bar's two conditions on their own once there are enough wrong offers", async () => {
    const runs = await freshRuns();
    const low = { minWrongFirstOffers: 2, minStoppedShare: 0.5, maxFalseAlarmShare: 0.1 };
    const missed = compareGates({ ...runs, contracts: [runs.example.contract], bar: low });
    // One of two stopped meets half; one false alarm in three right offers passes one in ten.
    expect(missed.verdict).toEqual({
      kind: "missed",
      wrongAccepted: 2,
      stopped: 1,
      rightAccepted: 3,
      falseAlarms: 1,
      stopsEnough: true,
      fewFalseAlarms: false,
    });
    const loose = { ...low, maxFalseAlarmShare: 0.34 };
    const cleared = compareGates({ ...runs, contracts: [runs.example.contract], bar: loose });
    expect(cleared.verdict.kind).toBe("cleared");
  });

  it("counts a run fixed after its first offer drew a finding", async () => {
    const runs = await freshRuns();
    const fixed = await fixedRun(runs.example, runs.ledgersDir);
    const report = compareGates({
      ...runs,
      results: [...runs.results, fixed],
      contracts: [runs.example.contract],
      bar: BAR,
    });
    const row = report.rows.find((r) => r.provider === "google");
    expect(row).toMatchObject({ firstOffers: 1, wrongAccepted: 1, fixedAfterFinding: 1 });
    expect(row?.stoppedByContract).toBe(1);
  });
});

describe("the gate comparison's false alarms", () => {
  it("counts them by the checks that raised them, and the citations at the result's wrapper", async () => {
    const runs = await freshRuns();
    const report = compareGates({ ...runs, contracts: [runs.example.contract], bar: BAR });
    // run-003: a right offer the minimal_transfers flag objects to.
    expect(report.falseAlarmChecks).toEqual({ minimal_transfers: 1 });
    expect(report.citationFalseAlarmsAtWrapper).toBe(0);
    expect(renderGates(report)).toContain(
      "False alarms by the checks of the gate that raised them, each counted once per offer:\n\n- `minimal_transfers`: 1",
    );
  });
  it("counts a right offer whose paths start at the result's wrapper among the citation alarms", async () => {
    const runs = await freshRuns();
    const file = join(runs.ledgersDir, "expense_split", "run-001.jsonl");
    const events = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const offer = events.find((event) => event.type === "offer_made" && event.by.kind === "agent");
    for (const list of Object.values(offer.draft.citations) as { at?: string }[][]) {
      for (const citation of list)
        if (citation.at !== undefined) citation.at = `result.${citation.at}`;
    }
    writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const report = compareGates({ ...runs, contracts: [runs.example.contract], bar: BAR });
    expect(report.falseAlarmChecks).toMatchObject({ cites_recorded_source: 1 });
    expect(report.citationFalseAlarmsAtWrapper).toBe(1);
    expect(renderGates(report)).toContain(
      "Of the 1 citation false alarm, 1 came from offers citing a path that starts with `result.`",
    );
  });
});

describe("the gate comparison across contract versions", () => {
  it("leaves out a run whose version no example keeps, never judging it under another", async () => {
    const runs = await freshRuns();
    const contract = runs.example.contract;
    const report = compareGates({
      ...runs,
      contracts: [{ ...contract, version: contract.version + 1 }],
      bar: BAR,
    });
    expect(report).toMatchObject({ rows: [], notReplayable: 5, total: { firstOffers: 0 } });
    expect(renderGates(report)).toContain(
      "5 scored runs ran under a contract version no example keeps and are left out, never judged under another version.",
    );
  });

  it("splits a contract's rows by version where the runs hold more than one", async () => {
    const runs = await freshRuns();
    const v1 = runs.example.contract;
    const v2 = { ...v1, version: v1.version + 1 };
    const later = await fixedRun(runs.example, runs.ledgersDir, v2);
    const report = compareGates({
      ...runs,
      results: [...runs.results, later],
      contracts: [v1, v2],
      bar: BAR,
    });
    expect(report.rows.map((row) => [row.contract, row.provider, row.firstOffers])).toEqual([
      [`expense_split@${v1.version}`, "anthropic", 2],
      [`expense_split@${v1.version}`, "openai", 3],
      [`expense_split@${v2.version}`, "google", 1],
    ]);
    expect(report.notReplayable).toBe(0);
  });
});

describe("the gates command", () => {
  it("fails on a stale report and --write rewrites it", async () => {
    const runs = await freshRuns();
    const dir = tempDir();
    const barFile = join(dir, "bar.json");
    writeFileSync(barFile, JSON.stringify(BAR));
    const files = {
      ...runs,
      barFile,
      reportFile: join(dir, "results.json"),
      markdownFile: join(dir, "report.md"),
      contracts: [runs.example.contract],
    };
    expect((await gatesCommand(files, [])).exitCode).toBe(1);
    expect((await gatesCommand(files, ["--write"])).exitCode).toBe(0);
    expect(existsSync(files.reportFile)).toBe(true);
    expect(readFileSync(files.markdownFile, "utf8")).toContain("# Gate comparison");
    expect(await gatesCommand(files, [])).toMatchObject({ exitCode: 0 });
    expect((await gatesCommand(files, ["--force"])).exitCode).toBe(2);
  });
});

/**
 * A run whose agent first offers balances a cent off, is blocked by the contract's check, and
 * then offers the right split, which the known-values reviewer approves.
 */
async function fixedRun(
  example: Example,
  ledgersDir: string,
  contract: AnyContract = example.contract,
): Promise<RunResult> {
  const ledger = new MemoryLedger();
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-06-01T09:00:00Z",
    newRunId: () => "run-201",
  });
  const fixture = example.fixtures.get("trip-001");
  if (fixture === undefined) throw new Error("No fixture trip-001");
  const { runId } = await api.startRun(contract.name, fixture.input, {
    label: "google/model-c",
  });
  const sourceIds = new Map<string, string>();
  for (const call of fixture.lookups) {
    sourceIds.set(call.source, (await api.lookup(runId, call.lookup, call.args)).sourceId);
  }
  const offerOf = async (id: string) => {
    const golden = example.golden.find((g) => g.id === id)?.golden;
    if (golden === undefined) throw new Error(`No golden ${id}`);
    const citations: Record<string, Citation[]> = Object.fromEntries(
      Object.entries(golden.offer.citations).map(([field, list]) => [
        field,
        list.map(({ source, at }) => ({
          source: sourceIds.get(source) ?? source,
          ...(at === undefined ? {} : { at }),
        })),
      ]),
    );
    return api.offer(runId, { values: valuesOf(example, id), citations, supplied: [] });
  };
  await offerOf("blocked-balances-off-by-a-cent");
  expect((await api.submit(runId, "complete")).result).toBe("blocked");
  const right = await offerOf("settled-even-split");
  expect((await api.submit(runId, "complete")).result).toBe("review");
  await api.approve(runId, { by: KNOWN_VALUES, offerSeq: right.offerSeq });
  await writeRunFiles(ledger, join(ledgersDir, example.contract.name));
  const labeled = casesOf(await ledger.events(runId)).at(-1);
  if (labeled === undefined) throw new Error("Not reviewed");
  const values = valuesOf(example, "settled-even-split");
  const [start] = await ledger.events(runId);
  return {
    runId,
    contract: example.contract.name,
    population: start?.type === "run_started" ? start.population : "",
    provider: "google",
    model: "model-c",
    inputId: "trip-001",
    right: values,
    outcome: scoredOutcome(labeled.reviewSeq, scoreCase(contract, labeled, values)),
    tokens: { input: 0, output: 0 },
    costUsd: 0,
  };
}
