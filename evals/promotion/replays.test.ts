import { fileURLToPath } from "node:url";
import { type AnyFulfiller, defineFulfiller, formatCase, MemoryLedger } from "stillpoint";
import { describe, expect, it } from "vitest";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { liveAgent } from "../agent/fulfillers.ts";
import { tempDir } from "../agent/proof.ts";
import { writeReplays } from "../agent/replay-files.ts";
import { chooseCases, committedCases, replayAll } from "../agent/replays.ts";
import { LEDGERS_DIR, RESULTS_FILE, resultsSchema } from "../agent/results.ts";
import { measuredRows } from "../evidence/measured.ts";
import { headlineBlock } from "../evidence/readme.ts";
import { replayBlock } from "../evidence/replays.ts";
import { gateReportSchema } from "../gates/gates.ts";
import { loadContracts, readJson } from "../load.ts";
import { promotionCases } from "./cases.ts";

// A replay pass written as the harness writes one, by a stand-in with the cheap Claude agent's
// identity, so its population has a case to show the row in. The stand-in fills the expense
// split with plain code: nothing here calls a model.
const agent = liveAgent("anthropic", "cheap");
const standIn = defineFulfiller({
  name: agent.name,
  version: agent.version,
  source: import.meta.url,
  config: agent.config,
  fulfill: splitter.fulfill as AnyFulfiller["fulfill"],
});

const contracts = await loadContracts(new URL("../../examples/", import.meta.url));
const results = (await readJson(fileURLToPath(RESULTS_FILE), resultsSchema)).runs;
const gates = await readJson(
  fileURLToPath(new URL("../gates/results.json", import.meta.url)),
  gateReportSchema,
);
const options = { results, ledgersDir: fileURLToPath(LEDGERS_DIR), contracts };

describe("the eval ledgers' cases with a replay pass committed", async () => {
  const { dir, remove } = tempDir();
  const ledger = new MemoryLedger();
  await replayAll({
    choices: chooseCases(await committedCases(), contracts).filter(
      (choice) => choice.entry.contract.name === "expense_split",
    ),
    agents: [{ provider: "anthropic", fulfiller: standIn }],
    ledger,
    now: () => "2026-12-11T09:00:00Z",
    log: () => undefined,
  });
  await writeReplays(ledger, dir, {
    [standIn.configHash]: { provider: "anthropic", model: agent.config.model },
  });
  const [withReplays, without] = await Promise.all([
    promotionCases({ ...options, replaysDir: dir }),
    promotionCases(options),
  ]);
  remove();

  it("shows the pass as its own row of its population's case", () => {
    const shown = withReplays.cases.find((c) => c.replay !== undefined);
    expect(shown?.replay).toMatchObject({ replayed: 60, notReplayable: [] });
    if (shown === undefined) throw new Error("No case shows the pass");
    expect(formatCase(shown).join("\n")).toContain("Replayed: 60 of 60 captured cases");
    expect(shown.population).toBe(
      `expense_split@2 fulfiller=${agent.name}@${agent.version}#${agent.configHash}`,
    );
    // The current agent has no live run on the expense split: its case is the pass's alone.
    expect(without.cases.some((c) => c.population === shown.population)).toBe(false);
  });

  it("leaves the measured rows and the headline as they were without it", () => {
    expect(measuredRows(withReplays)).toEqual(measuredRows(without));
    expect(headlineBlock(measuredRows(withReplays), gates)).toBe(
      headlineBlock(measuredRows(without), gates),
    );
  });

  it("puts the pass's row in outcomes, and its cost from the spend log", () => {
    const spend = [
      { at: "2026-12-11T09:00:01Z", runId: "replay-a-1", costUsd: 0.25 },
      { at: "2026-12-11T09:00:02Z", runId: "judgment-b", costUsd: 0.5 },
      { at: "2026-12-11T08:00:00Z", runId: "judgment-c", costUsd: 9 },
      { at: "2026-12-11T08:00:00Z", runId: "run-d", costUsd: 9 },
      { at: "2026-12-11T10:00:00Z", runId: "run-e", costUsd: 9 },
      { at: "2026-12-11T10:00:01Z", runId: "judgment-f", costUsd: 9 },
    ].map((line) => ({
      ...line,
      provider: "anthropic" as const,
      model: "m",
      inputTokens: 1,
      outputTokens: 1,
    }));
    const block = replayBlock(withReplays, spend);
    expect(block).toContain(
      `| expense_split@2 | anthropic | ${agent.config.model} | 60 | 0 | 60 | 0 | 60 of 60 |`,
    );
    expect(block).toContain(
      "The passes cost $0.75: $0.25 for the agents' calls and $0.50 for the judgment's",
    );
    expect(replayBlock(without, spend)).toBe("_No replay pass committed yet._");
  });
});
