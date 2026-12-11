import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type AnyContract, writeRunFiles } from "stillpoint";
import { describe, expect, it } from "vitest";
import type { RunResult } from "../agent/results.ts";
import { loadExample } from "../load.ts";
import { replayCommand } from "./command.ts";
import { describeError, describeMoved, replay } from "./replay.ts";
import { type EvalRuns, playRuns, tempDirs, tempEvalRuns, valuesOf } from "./test-runs.ts";
import {
  withAtMostTwoTransfers,
  withFullOwnerNames,
  withMemo,
  withoutMinimalTransfers,
  withShortTasks,
} from "./variants.ts";

const evalRuns = tempEvalRuns();
const tempDir = tempDirs();

function replayOver(
  runs: EvalRuns,
  contracts: readonly AnyContract[] = [runs.example.contract],
  results: readonly RunResult[] = runs.results,
) {
  return replay({ results, ledgersDir: runs.ledgersDir, contracts });
}

describe("replay under unchanged checks", () => {
  it("scores a case in each cell, a retried run and one left unfinished", async () => {
    const { results } = await evalRuns();
    expect(
      results.map(({ runId, outcome }) => [
        runId,
        outcome.kind === "scored" ? outcome.cell : outcome.kind,
      ]),
    ).toEqual([
      ["run-001", "good"],
      ["run-002", "wrong_but_valid"],
      ["run-003", "false_alarm"],
      ["run-004", "caught"],
      ["run-005", "unfinished"],
      ["run-006", "good"],
      ["run-007", "unfinished"],
    ]);
    expect(results.find((result) => result.runId === "run-006")?.outcome).toMatchObject({
      unscored: ["transfers"],
    });
  });

  it("reproduces every recorded outcome, with no error and no drift", async () => {
    const runs = await evalRuns();
    const report = replayOver(runs);
    expect(report).toMatchObject({ runFiles: 7, moved: [], errors: [], drift: [] });
    expect(report.rescored).toEqual(runs.results);
  });
});

describe("replay under changed checks", () => {
  it("lists the case a removed check stopped objecting to", async () => {
    const report = replayOver(await evalRuns(), [withoutMinimalTransfers]);
    expect(report.moved.flatMap(describeMoved)).toEqual([
      "expense_split trip-001 openai/model-b run-003: false_alarm → good",
      "  stopped firing: minimal_transfers at transfers",
    ]);
    expect(report.errors).toEqual([]);
  });

  it("lists every case an added check newly objects to, a case staying in its cell included", async () => {
    const report = replayOver(await evalRuns(), [withAtMostTwoTransfers]);
    expect(report.moved.flatMap(describeMoved)).toEqual([
      "expense_split trip-002 anthropic/model-a run-001: good → false_alarm",
      "  newly fires: at_most_two_transfers at transfers",
      "expense_split trip-002 anthropic/model-a run-002: wrong_but_valid → caught",
      "  newly fires: at_most_two_transfers at transfers",
      "expense_split trip-001 openai/model-b run-003: false_alarm → false_alarm",
      "  newly fires: at_most_two_transfers at transfers",
    ]);
    expect(report.rescored.map((result) => result.outcome)).toContainEqual({
      kind: "scored",
      reviewSeq: expect.any(Number),
      cell: "caught",
      wrongFields: ["transfers"],
      unscored: [],
      objections: [{ checkId: "at_most_two_transfers", path: ["transfers"] }],
      unscoredObjections: [],
      missing: [],
    });
  });

  it("says which fields a contract change left unscored", async () => {
    const report = replayOver(await evalRuns(), [withMemo]);
    const run006 = report.moved.find((moved) => moved.runId === "run-006");
    expect(run006 === undefined ? [] : describeMoved(run006)).toEqual([
      "expense_split trip-003 openai/model-b run-006: good → good",
      "  newly missing: memo",
      "  newly unscored: memo",
    ]);
  });

  it("fails the check, naming the moved case", async () => {
    const runs = await evalRuns();
    await replayCommand({ ...runs, contracts: [runs.example.contract] }, ["--write"]);
    const { output, exitCode } = await replayCommand(
      { ...runs, contracts: [withoutMinimalTransfers] },
      [],
    );
    expect(exitCode).toBe(1);
    expect(output).toContain("1 case moved:");
    expect(output).toContain("expense_split trip-001 openai/model-b run-003: false_alarm → good");
  });
});

describe("a list scored on some parts of its items", () => {
  const MEETING_ACTIONS = fileURLToPath(
    new URL("../../examples/meeting-actions/", import.meta.url),
  );

  /** One meeting-actions run, its tasks and quotes unscored, written as a committed ledger. */
  async function meetingRun() {
    const example = await loadExample(MEETING_ACTIONS);
    const items = valuesOf(example, "settled-three-items").items;
    if (!Array.isArray(items)) throw new Error("no items");
    // The known values word each task their own way and list the items in another order; with
    // tasks and quotes unscored, the agent's items still match on owner and due date.
    const right = {
      items: items.toReversed().map((item) => ({ ...(item as object), task: "Reworded." })),
    };
    const { ledger, results } = await playRuns(example, [
      {
        runId: "run-101",
        provider: "anthropic",
        model: "model-a",
        costUsd: 0.25,
        golden: "settled-three-items",
        fixture: "mtg-001",
        right,
        unscoredParts: ["items.task", "items.quote"],
        approve: true,
      },
    ]);
    const ledgersDir = tempDir();
    await writeRunFiles(ledger, join(ledgersDir, example.contract.name));
    return { example, results, ledgersDir };
  }

  it("rescores with the result's unscored parts", async () => {
    const { example, results, ledgersDir } = await meetingRun();
    expect(results[0]?.outcome).toMatchObject({
      cell: "good",
      unscored: ["items.quote", "items.task"],
    });
    expect(replay({ results, ledgersDir, contracts: [example.contract] })).toMatchObject({
      moved: [],
      errors: [],
    });
    // Without the parts, the reworded tasks would make the items wrong.
    const whole = results.map(({ unscoredParts: _, ...result }) => result);
    const moved = replay({ results: whole, ledgersDir, contracts: [example.contract] }).moved;
    expect(moved.map((m) => [m.recorded.cell, m.current.cell])).toEqual([
      ["good", "wrong_but_valid"],
    ]);
  });

  it("keeps the cell for a flag only at an unscored part, listing it apart, and moves it for one at a scored part", async () => {
    const { results, ledgersDir } = await meetingRun();
    const atTask = replay({ results, ledgersDir, contracts: [withShortTasks] });
    expect(atTask.moved.flatMap(describeMoved)).toEqual([
      "meeting_action_items mtg-001 anthropic/model-a run-101: good → good",
      "  newly fires at an unscored field: task_is_short at items.2.task",
    ]);
    expect(atTask.drift).toHaveLength(1);

    const atOwner = replay({ results, ledgersDir, contracts: [withFullOwnerNames] });
    expect(atOwner.moved.flatMap(describeMoved)).toEqual([
      "meeting_action_items mtg-001 anthropic/model-a run-101: good → false_alarm",
      "  newly fires: owner_named_in_full at items.0.owner",
      "  newly fires: owner_named_in_full at items.2.owner",
    ]);
  });
});

describe("replay errors", () => {
  const problems = (report: ReturnType<typeof replayOver>) => report.errors.map(describeError);

  it("reports a result with no run file, scored or unfinished", async () => {
    const runs = await evalRuns();
    for (const runId of ["run-002", "run-005"]) {
      rmSync(join(runs.ledgersDir, "expense_split", `${runId}.jsonl`));
    }
    expect(problems(replayOver(runs))).toEqual([
      "expense_split run-002: has a result but no run file expense_split/run-002.jsonl",
      "expense_split run-005: has a result but no run file expense_split/run-005.jsonl",
    ]);
  });

  it("reports a run file with no result", async () => {
    const runs = await evalRuns();
    const report = replayOver(
      runs,
      undefined,
      runs.results.filter((r) => r.runId !== "run-003"),
    );
    expect(problems(report)).toEqual(["expense_split run-003: has a run file but no result"]);
  });

  it("reports a run file in another contract's folder", async () => {
    const runs = await evalRuns();
    const elsewhere = join(runs.ledgersDir, "invoice_from_po");
    copyInto(runs, "run-001", elsewhere);
    expect(problems(replayOver(runs))).toEqual([
      "invoice_from_po run-001: fills expense_split, so it belongs in expense_split/",
    ]);
  });

  it("reports a result it can't score: no review there, a duplicate", async () => {
    const runs = await evalRuns();
    const [first, second] = runs.results;
    if (first?.outcome.kind !== "scored" || second === undefined) throw new Error("no runs");
    const results = [
      { ...first, outcome: { ...first.outcome, reviewSeq: 2 } },
      second,
      second,
      ...runs.results.slice(2),
    ];
    expect(problems(replayOver(runs, undefined, results))).toEqual([
      "expense_split run-001: has no review at event 2 to score",
      "expense_split run-002: has more than one result",
    ]);
  });

  it("never judges a run under another version than it ran under, and keeps its outcome", async () => {
    const runs = await evalRuns();
    const contract = runs.example.contract;
    const scored = ["run-001", "run-002", "run-003", "run-004", "run-006"];
    for (const contracts of [[], [{ ...contract, version: contract.version + 1 }]]) {
      const report = replayOver(runs, contracts);
      expect(report).toMatchObject({ errors: [], moved: [], drift: [] });
      expect(report.notReplayable).toEqual(
        scored.map((runId) => ({ contract: "expense_split", version: contract.version, runId })),
      );
      expect(report.rescored).toEqual(runs.results);
    }
    const both = replayOver(runs, [{ ...contract, version: contract.version + 1 }, contract]);
    expect(both).toMatchObject({ errors: [], moved: [], notReplayable: [] });
  });

  it("lists the results not replayed by version, and passes the check", async () => {
    const runs = await evalRuns();
    const files = {
      resultsFile: runs.resultsFile,
      ledgersDir: runs.ledgersDir,
      tableFile: runs.tableFile,
      outcomesFile: runs.outcomesFile,
      contracts: [],
    };
    expect((await replayCommand(files, ["--write"])).exitCode).toBe(0);
    const { output, exitCode } = await replayCommand(files, []);
    expect(output).toContain(
      `5 results ran under a contract version no example keeps, so they keep their recorded outcome, never judged under another version:\n  expense_split@${runs.example.contract.version}: 5 results`,
    );
    expect(exitCode).toBe(0);
  });

  it("reports a result whose population isn't its run's", async () => {
    const runs = await evalRuns();
    const results = runs.results.map((r) =>
      r.runId === "run-004" ? { ...r, population: "expense_split@1/other" } : r,
    );
    expect(problems(replayOver(runs, undefined, results))).toEqual([
      expect.stringMatching(
        /^expense_split run-004: is recorded in population expense_split@1\/other, but its run is in /,
      ),
    ]);
  });
});

function copyInto(runs: EvalRuns, runId: string, dir: string): void {
  mkdirSync(dir, { recursive: true });
  copyFileSync(
    join(runs.ledgersDir, "expense_split", `${runId}.jsonl`),
    join(dir, `${runId}.jsonl`),
  );
}
