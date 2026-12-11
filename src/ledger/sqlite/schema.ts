import { hashJson } from "../../contract/index.ts";
import { openBetterSqlite3 } from "./better-sqlite3.ts";
import type { Driver } from "./driver.ts";

/**
 * The ledger's tables, built by numbered migrations recorded in the database itself. An applied
 * migration is never edited: a change to the schema is a new migration, so a file written by
 * any earlier version opens in a later one.
 */
export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** Every refusal the database raises starts with this, so the ledger can tell them apart. */
export const REFUSAL_PREFIX = "ledger refusal: ";

// The database holds the ledger's rules itself, so a writer that bypasses the class (a script,
// another version, a raw SQL shell) can't rewrite history either. Every history-changing path
// is closed: UPDATE and DELETE abort, and INSERT OR REPLACE, which deletes the row it collides
// with without firing delete triggers, is refused by the insert trigger before it collides.
// The checks raise rather than lean on the unique indexes alone because an outer OR IGNORE or
// OR REPLACE would override an index's conflict but never a RAISE; the indexes stay as the
// structural guarantee for the default conflict mode.
const events: Migration = {
  version: 1,
  name: "events",
  sql: `
CREATE TABLE events (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  type TEXT NOT NULL,
  population TEXT,
  body TEXT NOT NULL CHECK (json_valid(body)),
  UNIQUE (run_id, seq),
  CHECK ((type = 'run_started') = (seq = 1)),
  CHECK ((type = 'run_started') = (population IS NOT NULL)),
  CHECK (json_extract(body, '$.runId') IS run_id),
  CHECK (json_extract(body, '$.type') IS type),
  CHECK (json_extract(body, '$.population') IS population)
) STRICT;

CREATE UNIQUE INDEX events_one_start_per_run ON events (run_id) WHERE type = 'run_started';
CREATE UNIQUE INDEX events_one_settlement_per_run ON events (run_id) WHERE type = 'settled';
CREATE INDEX events_runs_by_population ON events (population, id) WHERE type = 'run_started';

CREATE TRIGGER events_append_only BEFORE INSERT ON events
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}id_taken')
    WHERE EXISTS (SELECT 1 FROM events WHERE id = NEW.id);
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}run_exists')
    WHERE NEW.type = 'run_started' AND EXISTS (SELECT 1 FROM events WHERE run_id = NEW.run_id);
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}unknown_run')
    WHERE NEW.type IS NOT 'run_started' AND NOT EXISTS (
      SELECT 1 FROM events WHERE run_id = NEW.run_id AND type = 'run_started'
    );
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}already_settled')
    WHERE NEW.type = 'settled' AND EXISTS (
      SELECT 1 FROM events WHERE run_id = NEW.run_id AND type = 'settled'
    );
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}seq_out_of_order')
    WHERE NEW.seq IS NOT (SELECT coalesce(max(seq), 0) + 1 FROM events WHERE run_id = NEW.run_id);
END;

CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;

CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;
`,
};

// A population's rung is where its latest decision left it, so the database refuses a decision
// whose starting rung isn't that one: two people deciding on the same view can't both move it.
const decisions: Migration = {
  version: 2,
  name: "decisions",
  sql: `
CREATE TABLE decisions (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  population TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  rung_from TEXT NOT NULL CHECK (rung_from IN ('assist', 'auto')),
  rung_to TEXT NOT NULL CHECK (rung_to IN ('assist', 'auto')),
  body TEXT NOT NULL CHECK (json_valid(body)),
  UNIQUE (population, seq),
  CHECK (json_extract(body, '$.population') IS population),
  CHECK (json_extract(body, '$.from') IS rung_from),
  CHECK (json_extract(body, '$.to') IS rung_to)
) STRICT;

CREATE TRIGGER decisions_append_only BEFORE INSERT ON decisions
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}id_taken')
    WHERE EXISTS (SELECT 1 FROM decisions WHERE id = NEW.id);
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}seq_out_of_order')
    WHERE NEW.seq IS NOT (
      SELECT coalesce(max(seq), 0) + 1 FROM decisions WHERE population = NEW.population
    );
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}stale_decision')
    WHERE NEW.rung_from IS NOT coalesce(
      (SELECT rung_to FROM decisions WHERE population = NEW.population ORDER BY seq DESC LIMIT 1),
      'assist'
    );
END;

CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;

CREATE TRIGGER decisions_no_delete BEFORE DELETE ON decisions
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;
`,
};

// Qualifications never move a rung, so nothing about one depends on another: the table only
// numbers them within their population and refuses any change.
const qualifications: Migration = {
  version: 3,
  name: "qualifications",
  sql: `
CREATE TABLE qualifications (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  population TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  UNIQUE (population, seq),
  CHECK (json_extract(body, '$.population') IS population)
) STRICT;

CREATE TRIGGER qualifications_append_only BEFORE INSERT ON qualifications
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}id_taken')
    WHERE EXISTS (SELECT 1 FROM qualifications WHERE id = NEW.id);
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}seq_out_of_order')
    WHERE NEW.seq IS NOT (
      SELECT coalesce(max(seq), 0) + 1 FROM qualifications WHERE population = NEW.population
    );
END;

CREATE TRIGGER qualifications_no_update BEFORE UPDATE ON qualifications
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;

CREATE TRIGGER qualifications_no_delete BEFORE DELETE ON qualifications
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;
`,
};

// A replay run is scored, never reviewed or settled, and only a replay is scored: the database
// holds both rules, read from the run's start, as it holds the settlement rule. Replay records
// are numbered within their population and never changed, as qualifications are.
const replays: Migration = {
  version: 4,
  name: "replays",
  sql: `
CREATE TRIGGER events_replay_rules BEFORE INSERT ON events
WHEN NEW.type IN ('reviewed', 'settled', 'replay_scored')
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}replay_run')
    WHERE NEW.type IN ('reviewed', 'settled') AND EXISTS (
      SELECT 1 FROM events
      WHERE run_id = NEW.run_id AND type = 'run_started'
        AND json_extract(body, '$.replayOf') IS NOT NULL
    );
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}not_replay')
    WHERE NEW.type = 'replay_scored' AND EXISTS (
      SELECT 1 FROM events
      WHERE run_id = NEW.run_id AND type = 'run_started'
        AND json_extract(body, '$.replayOf') IS NULL
    );
END;

CREATE TABLE replay_records (
  id INTEGER PRIMARY KEY CHECK (id > 0),
  population TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  UNIQUE (population, seq),
  CHECK (json_extract(body, '$.population') IS population)
) STRICT;

CREATE TRIGGER replay_records_append_only BEFORE INSERT ON replay_records
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}id_taken')
    WHERE EXISTS (SELECT 1 FROM replay_records WHERE id = NEW.id);
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}seq_out_of_order')
    WHERE NEW.seq IS NOT (
      SELECT coalesce(max(seq), 0) + 1 FROM replay_records WHERE population = NEW.population
    );
END;

CREATE TRIGGER replay_records_no_update BEFORE UPDATE ON replay_records
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;

CREATE TRIGGER replay_records_no_delete BEFORE DELETE ON replay_records
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;
`,
};

export const MIGRATIONS: readonly Migration[] = [events, decisions, qualifications, replays];

// The record of migrations is history too, guarded like the events.
const MIGRATIONS_TABLE = `
CREATE TABLE IF NOT EXISTS migrations (
  version INTEGER PRIMARY KEY CHECK (version > 0),
  name TEXT NOT NULL,
  checksum TEXT NOT NULL
) STRICT;

CREATE TRIGGER IF NOT EXISTS migrations_append_only BEFORE INSERT ON migrations
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}migration_applied')
    WHERE EXISTS (SELECT 1 FROM migrations WHERE version = NEW.version);
END;

CREATE TRIGGER IF NOT EXISTS migrations_no_update BEFORE UPDATE ON migrations
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;

CREATE TRIGGER IF NOT EXISTS migrations_no_delete BEFORE DELETE ON migrations
BEGIN
  SELECT RAISE(ABORT, '${REFUSAL_PREFIX}append_only');
END;
`;

/**
 * Brings the database up to the latest migration and resolves to the versions it applied, in
 * order; none when the database is current. All of it runs in one write transaction, so two
 * processes opening the same new file can't both apply a migration. It refuses a database whose
 * applied migrations differ from these, or that a later version has migrated past them.
 */
export function migrate(driver: Driver, migrations: readonly Migration[] = MIGRATIONS): number[] {
  migrations.forEach((migration, i) => {
    if (migration.version !== i + 1) {
      throw new Error(`Migrations must be numbered from 1 in order; found ${migration.version}`);
    }
  });
  return driver.transaction(() => {
    driver.exec(MIGRATIONS_TABLE);
    const applied = driver
      .prepare("SELECT version, name, checksum FROM migrations ORDER BY version")
      .all();
    for (const row of applied) {
      const known = migrations[Number(row.version) - 1];
      if (known === undefined) {
        throw new Error(
          `The database has migration ${String(row.version)}, which this version of stillpoint ` +
            "doesn't know; open it with the version that wrote it, or a later one",
        );
      }
      if (row.name !== known.name || row.checksum !== checksumOf(known)) {
        throw new Error(
          `Migration ${known.version} ("${known.name}") differs from the one this database ` +
            "applied; an applied migration is never edited, so add a new one instead",
        );
      }
    }
    const record = driver.prepare(
      "INSERT INTO migrations (version, name, checksum) VALUES (?, ?, ?)",
    );
    const pending = migrations.slice(applied.length);
    for (const migration of pending) {
      driver.exec(migration.sql);
      record.run(migration.version, migration.name, checksumOf(migration));
    }
    return pending.map((migration) => migration.version);
  });
}

function checksumOf(migration: Migration): string {
  return hashJson(migration.sql);
}

/**
 * Opens a ledger database, `:memory:` or a file path, in WAL mode so readers never wait on the
 * writer, and migrates it. A second writer waits up to five seconds for the lock rather than
 * failing at once.
 */
export function openDatabase(path: string): Driver {
  const driver = openBetterSqlite3(path);
  try {
    driver.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    migrate(driver);
    return driver;
  } catch (error) {
    driver.close();
    throw error;
  }
}
