import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openBetterSqlite3 } from "./better-sqlite3.ts";
import { ConstraintError, type Driver } from "./driver.ts";
import { MIGRATIONS, type Migration, migrate, openDatabase } from "./schema.ts";

let dir: string;
let path: string;
const open: Driver[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "stillpoint-schema-"));
  path = join(dir, "ledger.db");
});

afterEach(() => {
  for (const driver of open.splice(0)) driver.close();
  rmSync(dir, { recursive: true, force: true });
});

function track(driver: Driver): Driver {
  open.push(driver);
  return driver;
}

function versions(driver: Driver): unknown[] {
  return driver
    .prepare("SELECT version FROM migrations ORDER BY version")
    .all()
    .map((row) => row.version);
}

const later: Migration = {
  version: MIGRATIONS.length + 1,
  name: "later",
  sql: "CREATE TABLE later (id INTEGER PRIMARY KEY) STRICT;",
};

describe("the ledger schema", () => {
  it("opens a file in WAL mode with every migration recorded", () => {
    const driver = track(openDatabase(path));
    expect(driver.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(versions(driver)).toEqual(MIGRATIONS.map((m) => m.version));
  });

  it("applies nothing to a database that's current", () => {
    openDatabase(path).close();
    const driver = track(openBetterSqlite3(path));
    expect(migrate(driver)).toEqual([]);
    expect(versions(driver)).toEqual(MIGRATIONS.map((m) => m.version));
  });

  it("applies only the migrations a database hasn't had", () => {
    openDatabase(path).close();
    const driver = track(openBetterSqlite3(path));
    expect(migrate(driver, [...MIGRATIONS, later])).toEqual([later.version]);
    expect(migrate(driver, [...MIGRATIONS, later])).toEqual([]);
  });

  it("refuses a database whose applied migration was since edited", () => {
    openDatabase(path).close();
    const driver = track(openBetterSqlite3(path));
    const [first, ...rest] = MIGRATIONS;
    const edited = { ...(first as Migration), sql: `${first?.sql}\n-- edited` };
    expect(() => migrate(driver, [edited, ...rest])).toThrow(/never edited/);
  });

  it("refuses a database a later version migrated past this one", () => {
    const newer = openBetterSqlite3(path);
    migrate(newer, [...MIGRATIONS, later]);
    newer.close();
    expect(() => openDatabase(path)).toThrow(/doesn't know/);
  });

  it("refuses migrations numbered out of order", () => {
    const driver = track(openBetterSqlite3(":memory:"));
    expect(() => migrate(driver, [{ ...later, version: 2 }])).toThrow(/numbered from 1/);
  });

  it("keeps the record of migrations append-only", () => {
    const driver = track(openDatabase(path));
    const refused = [
      "UPDATE migrations SET name = 'changed'",
      "DELETE FROM migrations",
      "INSERT OR REPLACE INTO migrations (version, name, checksum) VALUES (1, 'events', 'x')",
    ];
    for (const sql of refused) {
      expect(() => driver.prepare(sql).run(), sql).toThrow(ConstraintError);
    }
    expect(driver.prepare("SELECT name FROM migrations WHERE version = 1").get()).toEqual({
      name: "events",
    });
  });
});

describe("the events table, written with raw SQL", () => {
  let raw: Driver;

  // A second connection that never goes through the ledger class: only the database's own
  // constraints and triggers stand between it and the history.
  beforeEach(() => {
    track(openDatabase(path));
    raw = track(openBetterSqlite3(path));
    insert("run-001", 1, { type: "run_started", population: "toy@1" });
    insert("run-001", 2, { type: "offer_made" });
    insert("run-001", 3, { type: "settled" });
  });

  function insert(
    runId: string,
    seq: number,
    event: { type: string; population?: string },
    verb = "INSERT",
  ): void {
    raw
      .prepare(`${verb} INTO events (run_id, seq, type, population, body) VALUES (?, ?, ?, ?, ?)`)
      .run(runId, seq, event.type, event.population ?? null, JSON.stringify({ runId, ...event }));
  }

  function history(): readonly unknown[] {
    return raw.prepare("SELECT id, run_id, seq, type, body FROM events ORDER BY id").all();
  }

  it("refuses to update or delete an event", () => {
    const before = history();
    const refused = [
      "UPDATE events SET body = json_set(body, '$.type', 'changed')",
      "UPDATE events SET seq = seq + 10",
      "DELETE FROM events WHERE seq = 3",
      "DELETE FROM events",
    ];
    for (const sql of refused) {
      expect(() => raw.prepare(sql).run(), sql).toThrow(/append_only/);
    }
    expect(history()).toEqual(before);
  });

  it("refuses a second settlement, whatever the conflict clause", () => {
    const before = history();
    for (const verb of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE"]) {
      expect(() => insert("run-001", 4, { type: "settled" }, verb), verb).toThrow(
        /already_settled/,
      );
    }
    expect(history()).toEqual(before);
  });

  it("refuses to replace an event by colliding with its key", () => {
    const before = history();
    expect(() => insert("run-001", 2, { type: "offer_made" }, "INSERT OR REPLACE")).toThrow(
      /seq_out_of_order/,
    );
    const body = JSON.stringify({ runId: "run-002", type: "run_started", population: "toy@1" });
    const replaceById = raw.prepare(
      "INSERT OR REPLACE INTO events (id, run_id, seq, type, population, body) " +
        "VALUES (1, 'run-002', 1, 'run_started', 'toy@1', ?)",
    );
    expect(() => replaceById.run(body)).toThrow(/id_taken/);
    expect(history()).toEqual(before);
  });

  it("refuses a second start, an event for no run, and a gap in the numbering", () => {
    expect(() => insert("run-001", 1, { type: "run_started", population: "toy@1" })).toThrow(
      /run_exists/,
    );
    expect(() => insert("run-404", 1, { type: "offer_made" })).toThrow(/unknown_run/);
    expect(() => insert("run-001", 9, { type: "offer_made" })).toThrow(/seq_out_of_order/);
  });

  it("refuses columns that disagree with the stored event", () => {
    const write = raw.prepare(
      "INSERT INTO events (run_id, seq, type, population, body) VALUES (?, ?, ?, ?, ?)",
    );
    const start =
      (body: object | string, population: string | null = "toy@1") =>
      () =>
        write.run(
          "run-002",
          1,
          "run_started",
          population,
          typeof body === "string" ? body : JSON.stringify(body),
        );
    expect(start({ runId: "run-003", type: "run_started", population: "toy@1" })).toThrow(
      ConstraintError,
    );
    expect(start({ runId: "run-002", type: "settled", population: "toy@1" })).toThrow(
      ConstraintError,
    );
    expect(start({ runId: "run-002", type: "run_started", population: "other@1" })).toThrow(
      ConstraintError,
    );
    expect(start({ runId: "run-002", type: "run_started" }, null)).toThrow(ConstraintError);
    expect(start("not json")).toThrow(ConstraintError);
    expect(start({ runId: "run-002", type: "run_started", population: "toy@1" })).not.toThrow();
  });
});

describe("the decisions table, written with raw SQL", () => {
  let raw: Driver;

  beforeEach(() => {
    track(openDatabase(path));
    raw = track(openBetterSqlite3(path));
  });

  function decide(population: string, seq: number, from: string, to: string, verb = "INSERT") {
    raw
      .prepare(
        `${verb} INTO decisions (population, seq, rung_from, rung_to, body) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(population, seq, from, to, JSON.stringify({ population, from, to }));
  }

  function decisions(): readonly unknown[] {
    return raw.prepare("SELECT id, population, seq, rung_from, rung_to FROM decisions").all();
  }

  it("refuses a decision from a rung the population isn't at", () => {
    expect(() => decide("toy@1", 1, "auto", "assist")).toThrow(/stale_decision/);
    decide("toy@1", 1, "assist", "auto");
    expect(() => decide("toy@1", 2, "assist", "auto")).toThrow(/stale_decision/);
    decide("toy@1", 2, "auto", "assist");
    expect(decisions()).toHaveLength(2);
  });

  it("refuses to update, delete or replace a decision, or skip a number", () => {
    decide("toy@1", 1, "assist", "auto");
    const before = decisions();
    for (const sql of ["UPDATE decisions SET rung_to = 'assist'", "DELETE FROM decisions"]) {
      expect(() => raw.prepare(sql).run(), sql).toThrow(/append_only/);
    }
    expect(() => decide("toy@1", 1, "assist", "auto", "INSERT OR REPLACE")).toThrow(
      /seq_out_of_order/,
    );
    expect(() => decide("toy@1", 5, "auto", "assist")).toThrow(/seq_out_of_order/);
    expect(decisions()).toEqual(before);
  });

  it("refuses columns that disagree with the stored decision", () => {
    const write = raw.prepare(
      "INSERT INTO decisions (population, seq, rung_from, rung_to, body) VALUES (?, ?, ?, ?, ?)",
    );
    const body = { population: "toy@1", from: "assist", to: "auto" };
    expect(() => write.run("other@1", 1, "assist", "auto", JSON.stringify(body))).toThrow(
      ConstraintError,
    );
    expect(() => write.run("toy@1", 1, "assist", "assist", JSON.stringify(body))).toThrow(
      ConstraintError,
    );
    expect(() => write.run("toy@1", 1, "assist", "upward", JSON.stringify(body))).toThrow(
      ConstraintError,
    );
    expect(() => write.run("toy@1", 1, "assist", "auto", "not json")).toThrow(ConstraintError);
    expect(decisions()).toEqual([]);
  });
});

describe("the qualifications table, written with raw SQL", () => {
  let raw: Driver;

  beforeEach(() => {
    track(openDatabase(path));
    raw = track(openBetterSqlite3(path));
  });

  function qualify(population: string, seq: number, verb = "INSERT") {
    raw
      .prepare(`${verb} INTO qualifications (population, seq, body) VALUES (?, ?, ?)`)
      .run(population, seq, JSON.stringify({ population }));
  }

  function qualifications(): readonly unknown[] {
    return raw.prepare("SELECT id, population, seq FROM qualifications").all();
  }

  it("refuses to update, delete or replace a qualification, or skip a number", () => {
    qualify("toy@1", 1);
    const before = qualifications();
    for (const sql of ["UPDATE qualifications SET seq = 2", "DELETE FROM qualifications"]) {
      expect(() => raw.prepare(sql).run(), sql).toThrow(/append_only/);
    }
    expect(() => qualify("toy@1", 1, "INSERT OR REPLACE")).toThrow(/seq_out_of_order/);
    expect(() => qualify("toy@1", 3)).toThrow(/seq_out_of_order/);
    expect(() =>
      raw
        .prepare("INSERT INTO qualifications (population, seq, body) VALUES (?, ?, ?)")
        .run("other@1", 1, JSON.stringify({ population: "toy@1" })),
    ).toThrow(ConstraintError);
    expect(qualifications()).toEqual(before);
  });
});
