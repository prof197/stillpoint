import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LedgerEvent } from "./events.ts";
import { formatRun, loadRunFiles, parseRun, readRunFiles, writeRunFiles } from "./jsonl.ts";
import { MemoryLedger } from "./memory.ts";

const reviewer = { kind: "automated", name: "known-values" } as const;

function run(runId: string, at: string, population = "toy@1"): LedgerEvent[] {
  return [
    {
      type: "run_started",
      runId,
      at,
      by: { kind: "agent" },
      contract: { name: "toy", version: 1 },
      stillpoint: "0.1.0",
      input: { tripId: "trip-001" },
      population,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
    },
    {
      type: "offer_made",
      runId,
      at,
      by: { kind: "agent" },
      sent: { values: { total: 3000 }, citations: {} },
      supplied: [],
      draft: { values: { total: 3000 }, citations: {} },
      validation: { outcome: "valid", findings: [], missing: [] },
    },
    {
      type: "reviewed",
      runId,
      at,
      by: reviewer,
      action: "approve",
      offerSeq: 2,
      verdicts: [],
      changes: [],
    },
  ];
}

async function ledgerOf(...runs: LedgerEvent[][]): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  for (const events of runs) for (const event of events) await ledger.append(event);
  return ledger;
}

const scratch = () => mkdtempSync(join(tmpdir(), "stillpoint-jsonl-"));

describe("the committed-ledger format", () => {
  it("writes one file per run, an event per line, keys sorted", async () => {
    const ledger = await ledgerOf(run("run-001", "2026-08-01T09:00:00Z"));
    const dir = scratch();
    expect(await writeRunFiles(ledger, dir)).toEqual(["run-001"]);
    expect(readdirSync(dir)).toEqual(["run-001.jsonl"]);
    const lines = readFileSync(join(dir, "run-001.jsonl"), "utf8").split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toBe("");
    expect(lines[0]?.startsWith('{"at":"2026-08-01T09:00:00Z","blockedSubmitLimit":3,')).toBe(true);
  });

  it("rebuilds a ledger with the same events and cases, runs in the order they started", async () => {
    const original = await ledgerOf(
      run("run-b", "2026-08-01T09:00:00Z"),
      run("run-a", "2026-08-01T09:00:00Z", "toy@1 label=x"),
      run("run-c", "2026-07-01T09:00:00Z"),
    );
    const dir = scratch();
    await writeRunFiles(original, dir);
    const rebuilt = new MemoryLedger();
    expect(await loadRunFiles(dir, rebuilt)).toBe(3);
    expect((await rebuilt.runs()).map((start) => start.runId)).toEqual(["run-c", "run-a", "run-b"]);
    for (const runId of ["run-a", "run-b", "run-c"]) {
      expect(await rebuilt.events(runId)).toEqual(await original.events(runId));
    }
    const byRun = (cases: readonly { runId: string }[]) =>
      [...cases].sort((x, y) => (x.runId < y.runId ? -1 : 1));
    expect(byRun(await rebuilt.cases({ population: "toy@1" }))).toEqual(
      byRun(await original.cases({ population: "toy@1" })),
    );
    expect((await rebuilt.cases()).map((c) => c.reviewer)).toEqual([reviewer, reviewer, reviewer]);
  });

  it("writes one population's runs when asked", async () => {
    const ledger = await ledgerOf(
      run("run-001", "2026-08-01T09:00:00Z"),
      run("run-002", "2026-08-01T09:00:00Z", "toy@1 label=x"),
    );
    const dir = scratch();
    expect(await writeRunFiles(ledger, dir, { population: "toy@1 label=x" })).toEqual(["run-002"]);
    expect(readdirSync(dir)).toEqual(["run-002.jsonl"]);
  });

  it("reads back exactly what it wrote", async () => {
    const ledger = await ledgerOf(run("run-001", "2026-08-01T09:00:00Z"));
    const events = await ledger.events("run-001");
    expect(parseRun(formatRun(events), "run-001.jsonl")).toEqual(events);
  });

  it("refuses a file that isn't one whole run, naming the file and line", async () => {
    const ledger = await ledgerOf(run("run-001", "2026-08-01T09:00:00Z"));
    const text = formatRun(await ledger.events("run-001"));
    const [first = "", second = "", third = ""] = text.trimEnd().split("\n");
    expect(() => parseRun(`${first}\nnot json\n`, "run-001.jsonl")).toThrow(
      /run-001.jsonl:2: not JSON/,
    );
    expect(() => parseRun(`${first}\n{"seq":2}\n`, "f")).toThrow(/f:2: not a stored event/);
    expect(() => parseRun(`${second}\n`, "f")).toThrow(/doesn't start with run_started/);
    expect(() => parseRun(`${first}\n${third}\n`, "f")).toThrow(/event 2 is numbered 3/);
    const other = third
      .replace('"runId":"run-001"', '"runId":"run-002"')
      .replace('"seq":3', '"seq":2');
    expect(() => parseRun(`${first}\n${other}\n`, "f")).toThrow(/belongs to run "run-002"/);
  });

  it("refuses a file whose name isn't its run's, and a run id that can't name a file", async () => {
    const ledger = await ledgerOf(run("run-001", "2026-08-01T09:00:00Z"));
    const dir = scratch();
    writeFileSync(join(dir, "run-009.jsonl"), formatRun(await ledger.events("run-001")));
    expect(() => readRunFiles(dir)).toThrow(/holds run "run-001", not its name's/);
    const odd = await ledgerOf(run("../escape", "2026-08-01T09:00:00Z"));
    await expect(writeRunFiles(odd, scratch())).rejects.toThrow(/can't name a file/);
  });
});
