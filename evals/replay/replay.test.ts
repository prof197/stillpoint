import { describe, expect, it } from "vitest";
import { committedFiles, replayFiles } from "./command.ts";
import { describeError, describeMoved } from "./replay.ts";

// The CI replay check: every committed agent-eval run scored again under the current checks,
// with no key. No runs recorded yet is a valid state, and passes.
const { report, table, committedTable } = await replayFiles(await committedFiles());

describe("replaying the committed agent-eval runs", () => {
  it("finds a run file for every result, and a result for every run file", () => {
    expect(report.errors.map(describeError)).toEqual([]);
  });

  it("moves no case under the current checks", () => {
    // Compared as lines, so a failure lists each moved case and what fires differently.
    expect(report.moved.flatMap(describeMoved)).toEqual([]);
  });

  it("rebuilds the results table in outcomes exactly", () => {
    expect(committedTable).toBe(table);
  });
});
