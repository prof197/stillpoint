import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeLedgerConformance } from "../conformance.ts";
import type { LedgerEvent } from "../events.ts";
import { LedgerRefusal } from "../ledger.ts";
import { openBetterSqlite3 } from "./better-sqlite3.ts";
import { ConstraintError, type Driver } from "./driver.ts";
import { SqliteLedger } from "./ledger.ts";
import { MIGRATIONS, openDatabase } from "./schema.ts";

let dir: string;
const opened: { close(): void }[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stillpoint-ledger-"));
});

afterEach(() => {
  for (const handle of opened.splice(0)) handle.close();
  rmSync(dir, { recursive: true, force: true });
});

function track<T extends { close(): void }>(handle: T): T {
  opened.push(handle);
  return handle;
}

let files = 0;
describeLedgerConformance("SqliteLedger", () =>
  track(SqliteLedger.open(join(dir, `ledger-${++files}.db`))),
);

describeLedgerConformance("SqliteLedger in memory", () => track(SqliteLedger.open(":memory:")));

const agent = { kind: "agent" } as const;

function start(runId: string): LedgerEvent {
  return {
    type: "run_started",
    runId,
    at: "2026-08-01T09:00:00Z",
    by: agent,
    contract: { name: "toy", version: 1 },
    stillpoint: "0.0.0",
    input: { tripId: "trip-001" },
    population: "toy@1",
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
  };
}

function settle(runId: string): LedgerEvent {
  return {
    type: "settled",
    runId,
    at: "2026-08-01T09:05:00Z",
    by: agent,
    offerSeq: 1,
    values: { total: 3000 },
    via: { type: "submitted", seq: 1 },
  };
}

function approve(runId: string): LedgerEvent {
  return {
    type: "reviewed",
    runId,
    at: "2026-08-01T09:04:00Z",
    by: { kind: "person", name: "reviewer-one" },
    action: "approve",
    verdicts: [],
    changes: [],
  };
}

describe("SqliteLedger in a file", () => {
  it("keeps its history when reopened, without applying a migration again", async () => {
    const path = join(dir, "ledger.db");
    const first = SqliteLedger.open(path);
    await first.append(start("run-001"));
    await first.append(approve("run-001"));
    await first.append(settle("run-001"));
    const cases = await first.cases();
    first.close();

    const reopened = track(SqliteLedger.open(path));
    expect((await reopened.events("run-001")).map((e) => [e.seq, e.type])).toEqual([
      [1, "run_started"],
      [2, "reviewed"],
      [3, "settled"],
    ]);
    expect(await reopened.cases()).toEqual(cases);
    expect(cases).toHaveLength(1);
    await expect(reopened.append(settle("run-001"))).rejects.toBeInstanceOf(LedgerRefusal);
    await reopened.append(start("run-002"));
    expect((await reopened.runs()).map((r) => r.runId)).toEqual(["run-001", "run-002"]);

    const raw: Driver = track(openBetterSqlite3(path));
    expect(raw.prepare("SELECT version FROM migrations ORDER BY version").all()).toEqual(
      MIGRATIONS.map((m) => ({ version: m.version })),
    );
  });

  it("shares one history between two connections", async () => {
    const path = join(dir, "ledger.db");
    const one = track(SqliteLedger.open(path));
    const two = track(SqliteLedger.open(path));
    await one.append(start("run-001"));
    await two.append(settle("run-001"));
    await expect(one.append(settle("run-001"))).rejects.toMatchObject({
      code: "already_settled",
    });
    expect((await one.events("run-001")).map((e) => e.seq)).toEqual([1, 2]);
  });

  it("fails loudly on a stored row the event schema no longer accepts", async () => {
    const path = join(dir, "ledger.db");
    const ledger = track(SqliteLedger.open(path));
    await ledger.append(start("run-001"));
    const raw = track(openBetterSqlite3(path));
    raw
      .prepare("INSERT INTO events (run_id, seq, type, body) VALUES (?, ?, ?, ?)")
      .run("run-001", 2, "settled", JSON.stringify({ runId: "run-001", type: "settled" }));
    await expect(ledger.events("run-001")).rejects.toThrow();
  });

  it("can't be rewritten with raw SQL beneath the class", async () => {
    const path = join(dir, "ledger.db");
    const ledger = track(SqliteLedger.open(path));
    await ledger.append(start("run-001"));
    await ledger.append(settle("run-001"));
    const before = await ledger.events("run-001");

    const raw = track(openBetterSqlite3(path));
    const second = JSON.stringify({ ...settle("run-001"), values: { total: 1 } });
    const refused = [
      "UPDATE events SET body = json_set(body, '$.values.total', 1) WHERE type = 'settled'",
      "DELETE FROM events WHERE type = 'settled'",
      `INSERT INTO events (run_id, seq, type, body) VALUES ('run-001', 3, 'settled', '${second}')`,
      `INSERT OR REPLACE INTO events (run_id, seq, type, body)
       VALUES ('run-001', 2, 'settled', '${second}')`,
    ];
    for (const sql of refused) {
      expect(() => raw.prepare(sql).run(), sql).toThrow(ConstraintError);
    }
    expect(await ledger.events("run-001")).toEqual(before);
  });

  it("lists a population's runs through its index", () => {
    const raw = track(openDatabase(":memory:"));
    const plan = raw
      .prepare(
        "EXPLAIN QUERY PLAN SELECT seq, body FROM events " +
          "WHERE type = 'run_started' AND population = ? ORDER BY id",
      )
      .all("toy@1")
      .map((row) => String(row.detail));
    expect(plan.join("\n")).toMatch(/USING INDEX events_runs_by_population/);
    expect(plan.join("\n")).not.toMatch(/TEMP B-TREE/);
  });
});
