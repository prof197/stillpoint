import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { AnyContract } from "stillpoint";
import { describe, expect, it } from "vitest";
import { resultsSchema } from "../agent/results.ts";
import { type ReplayFiles, replayCommand } from "./command.ts";
import { replay } from "./replay.ts";
import { renderTable, tableIn } from "./table.ts";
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
      "README.md's agent-eval table isn't the one the ledgers rebuild.",
    );

    const before = resultsIn(at.resultsFile);
    expect((await replayCommand(at, ["--write"])).exitCode).toBe(0);
    expect(resultsIn(at.resultsFile)).toEqual(before);
    expect(tableIn(read(at.readmeFile))).toBe(renderTable(before));
    expect(read(at.readmeFile)).toMatch(/^# Results\n\n<!-- agent-evals:start -->\n\| Contract /);
    expect(await replayCommand(at, [])).toEqual({
      output: "Replayed 5 results over 5 run files.\nNo case moved.",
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
      /\| expense_split \| openai {4}\| model-b \|\s+0 \|\s+1 \|\s+0 \|\s+1 \|/,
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
