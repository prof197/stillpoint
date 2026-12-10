import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AnyContract } from "stillpoint";
import { describe, expect, it } from "vitest";
import { resultsSchema } from "../agent/results.ts";
import { type ReplayFiles, replayCommand } from "./command.ts";
import { replay } from "./replay.ts";
import { renderTable, splitTable, tableIn } from "./table.ts";
import { tempEvalRuns } from "./test-runs.ts";
import { withoutMinimalTransfers } from "./variants.ts";

// Write mode only ever runs here on temp copies, never on the committed files.
const evalRuns = tempEvalRuns();

async function files(): Promise<ReplayFiles & { readonly contract: AnyContract }> {
  const runs = await evalRuns();
  return { ...runs, contracts: [runs.example.contract], contract: runs.example.contract };
}

const read = (file: string) => readFileSync(file, "utf8");
const resultsIn = (file: string) => resultsSchema.parse(JSON.parse(read(file))).runs;

describe("the replay command", () => {
  it("fails on a README table the ledgers don't rebuild, and --write rebuilds it", async () => {
    const at = await files();
    const stale = await replayCommand(at, []);
    expect(stale.exitCode).toBe(1);
    expect(stale.output).toContain(
      "README.md's agent-eval table, or its notes in outcomes, isn't what the ledgers rebuild.",
    );

    const before = resultsIn(at.resultsFile);
    expect((await replayCommand(at, ["--write"])).exitCode).toBe(0);
    expect(resultsIn(at.resultsFile)).toEqual(before);
    expect(tableIn(read(at.readmeFile))).toBe(splitTable(renderTable(before)).readme);
    expect(read(at.readmeFile)).toBe(
      [
        "# Results",
        "",
        "<!-- agent-evals:start -->",
        "| Contract      | Provider  | Model   | Unflagged output requiring correction | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |",
        "| ------------- | --------- | ------- | ------------------------------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |",
        "| expense_split | anthropic | model-a |                                     1 |      0 |           0 |    1 |              0 |          1 |    3 |       0.55 |",
        "| expense_split | openai    | model-b |                                     0 |      1 |           1 |    1 |              0 |          0 |    3 |       1.35 |",
        "| **Total**     |           |         |                                     1 |      1 |           1 |    2 |              0 |          1 |    6 |       1.90 |",
        "",
        "A full run, 6 runs in 7 attempts, cost $1.90 at the list prices it used, under the $40.00 spend cap.",
        "<!-- agent-evals:end -->",
        "",
      ].join("\n"),
    );
    expect(read(at.outcomesFile)).toBe(
      [
        "# Outcomes",
        "",
        "<!-- agent-evals-notes:start -->",
        "Unscored fields have no right value to compare, so they count neither as right nor as wrong:",
        "",
        "- `expense_split`: `transfers`",
        "",
        "Blockers and flags that fired only at unscored fields, which stay out of the cells, by contract:",
        "",
        "- `expense_split`: none",
        "",
        "The blockers and flags behind the false alarms, each counted once per run it objected to:",
        "",
        "- `expense_split`: 1 run (minimal_transfers ×1)",
        "",
        "Unfinished runs, by provider and reason:",
        "",
        "- anthropic: 1 unfinished (spend cap reached ×1)",
        "- openai: none unfinished; 1 finished on a later attempt (provider error: HTTP 500 ×1)",
        "<!-- agent-evals-notes:end -->",
        "",
      ].join("\n"),
    );
    expect(await replayCommand(at, [])).toEqual({
      output: "Replayed 7 results over 7 run files.\nNo case moved.",
      exitCode: 0,
    });
  });

  it("records the current scores after a deliberate check change", async () => {
    const at = await files();
    await replayCommand(at, ["--write"]);
    const changed = { ...at, contracts: [withoutMinimalTransfers] };
    expect((await replayCommand(changed, [])).exitCode).toBe(1);

    const written = await replayCommand(changed, ["--write"]);
    expect(written.exitCode).toBe(0);
    expect(written.output).toContain("1 case moved:");
    const run003 = resultsIn(at.resultsFile).find((result) => result.runId === "run-003");
    expect(run003?.outcome).toMatchObject({ kind: "scored", cell: "good", objections: [] });
    expect(tableIn(read(at.readmeFile))).toMatch(
      /\| expense_split \| openai {4}\| model-b \|\s+0 \|\s+1 \|\s+0 \|\s+2 \|/,
    );
    expect((await replayCommand(changed, [])).exitCode).toBe(0);

    // Under the original checks, the rewritten record is now the one that moved.
    const back = replay({ ...at, results: resultsIn(at.resultsFile) });
    expect(
      back.moved.map((moved) => [moved.runId, moved.recorded.cell, moved.current.cell]),
    ).toEqual([["run-003", "good", "false_alarm"]]);
  });

  it("writes results.json as the repo's formatter lays it out", async () => {
    const at = await files();
    await replayCommand(at, ["--write"]);
    expect(read(at.resultsFile)).toContain('"path": ["transfers"]');
  });

  it("writes nothing while a result can't be replayed", async () => {
    const at = await files();
    rmSync(join(at.ledgersDir, "expense_split", "run-001.jsonl"));
    const [results, readme] = [read(at.resultsFile), read(at.readmeFile)];
    const refused = await replayCommand(at, ["--write"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("expense_split run-001: has a result but no run file");
    expect(refused.output).toContain("Nothing was written: fix the errors first.");
    expect([read(at.resultsFile), read(at.readmeFile)]).toEqual([results, readme]);
  });

  it("refuses an argument it doesn't take", async () => {
    const at = await files();
    expect(await replayCommand(at, ["--wirte"])).toEqual({
      output: "Unknown argument --wirte; replay takes only --write.",
      exitCode: 2,
    });
  });
});
