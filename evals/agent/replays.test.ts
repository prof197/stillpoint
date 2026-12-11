import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryLedger } from "stillpoint";
import { describe, expect, it } from "vitest";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { loadContracts } from "../load.ts";
import { tempDir } from "./proof.ts";
import { loadReplays, readReplayAgents, writeReplays } from "./replay-files.ts";
import {
  AGENT_REPLAYER,
  type CaseChoice,
  chooseCases,
  committedCases,
  main,
  replayAll,
} from "./replays.ts";

const kept = await loadContracts(new URL("../../examples/", import.meta.url));
const cases = await committedCases();

describe("the cases the agent-eval replay chooses", () => {
  const choices = chooseCases(cases, kept);
  const byName = (name: string) => choices.find((choice) => choice.entry.contract.name === name);

  it("takes every settled case whose agent saw the current contract, earlier versions too", () => {
    expect(choices.map((c) => [c.entry.contract.name, c.cases.length])).toEqual([
      ["donor_thank_you", 119],
      ["expense_split", 60],
      ["invoice_from_po", 60],
      ["meeting_action_items", 60],
    ]);
    expect(new Set(byName("donor_thank_you")?.cases.map((c) => c.contract.version))).toEqual(
      new Set([1, 2]),
    );
  });

  it("leaves out, with why, the cases whose agent saw another contract", () => {
    expect(byName("invoice_from_po")?.leftOut).toEqual([
      {
        version: 1,
        cases: 50,
        reason: "its agent saw a different contract, so its lookups differ",
      },
    ]);
    expect(
      choices.flatMap((choice) => (choice === byName("invoice_from_po") ? [] : choice.leftOut)),
    ).toEqual([]);
  });

  it("leaves out a version that isn't kept, and a later one", () => {
    const current = kept.filter((c) => c.name !== "expense_split" || c.version === 2);
    const [choice] = chooseCases(
      cases.map((c) =>
        c.contract.name === "expense_split" ? { ...c, contract: { ...c.contract, version: 3 } } : c,
      ),
      current,
    ).filter((c) => c.entry.contract.name === "expense_split");
    expect(choice?.cases).toEqual([]);
    expect(choice?.leftOut).toEqual([
      { version: 3, cases: 60, reason: "a later version than the current one" },
    ]);
  });
});

describe("the agent-eval replay's dry run", () => {
  it("prices one run per chosen case for each provider, sending nothing", async () => {
    const lines: string[] = [];
    expect(
      await main(["--dry-run", "--tier", "cheap", "--providers", "anthropic,openai"], (line) =>
        lines.push(line),
      ),
    ).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("invoice_from_po@2: 60 cases to replay");
    expect(text).toContain("left out: 50 of version 1, its agent saw a different contract");
    expect(text).toMatch(/Total, cheap tier: 598 runs, expected \$/);
    expect(text).toContain("nothing is sent and no key is read");
  });

  it("refuses without a tier or with both modes", async () => {
    const out = () => undefined;
    expect(await main(["--dry-run"], out)).toBe(2);
    expect(await main(["--dry-run", "--live", "--tier", "cheap"], out)).toBe(2);
  });
});

describe("an agent-eval replay pass, written and read back", () => {
  it("keeps each replay under its population and each pass's record, apart from the eval runs", async () => {
    const choices = chooseCases(cases, kept).filter(
      (choice) => choice.entry.contract.name === "expense_split",
    ) as CaseChoice[];
    const ledger = new MemoryLedger();
    const logged: string[] = [];
    // Plain code stands in for a model: it fills the same contract, with no network.
    await replayAll({
      choices,
      agents: [{ provider: "anthropic", fulfiller: splitter }],
      ledger,
      now: () => "2026-12-11T09:00:00Z",
      log: (line) => logged.push(line),
    });
    expect(logged).toEqual(["anthropic expense_split@2: 60 replayed, 0 not replayable"]);

    const { dir, remove } = tempDir();
    try {
      await writeReplays(ledger, dir, {
        [splitter.configHash]: { provider: "anthropic", model: "none" },
      });
      const [population] = (await ledger.replayRecords()).map((record) => record.population);
      expect(population).toMatch(/^expense_split@2 fulfiller=plain_splitter@1#\w+ replay$/);
      expect(readdirSync(join(dir, "ledgers", "expense_split"))).toHaveLength(60);
      const passes = readFileSync(join(dir, "passes.jsonl"), "utf8").trim().split("\n");
      expect(passes).toHaveLength(1);
      expect(JSON.parse(passes[0] ?? "{}")).toMatchObject({
        by: AGENT_REPLAYER,
        notReplayable: [],
      });

      const read = new MemoryLedger();
      expect(await loadReplays(dir, read)).toBe(1);
      expect(await read.replayRecords()).toEqual(await ledger.replayRecords());
      expect(readReplayAgents(dir)).toEqual({
        [splitter.configHash]: { provider: "anthropic", model: "none" },
      });
      expect((await read.runs()).length).toBe(60);
    } finally {
      remove();
    }
  });

  it("reads no pass from a folder that holds none", async () => {
    const { dir, remove } = tempDir();
    try {
      expect(await loadReplays(dir, new MemoryLedger())).toBe(0);
    } finally {
      remove();
    }
  });
});
