import { casesOf, type LabeledCase } from "../cases.ts";
import {
  type Decision,
  decisionSchema,
  type LedgerEvent,
  ledgerEventSchema,
  type Qualification,
  qualificationSchema,
  type ReplayRecord,
  replayRecordSchema,
  type StoredDecision,
  type StoredEvent,
  type StoredEventOf,
  type StoredQualification,
  type StoredReplayRecord,
  storedDecisionSchema,
  storedEventSchema,
  storedQualificationSchema,
  storedReplayRecordSchema,
} from "../events.ts";
import { deepFreeze } from "../freeze.ts";
import {
  type Ledger,
  LedgerRefusal,
  type LedgerRefusalCode,
  NOT_REPLAY,
  REPLAY_RUN,
  type Rung,
} from "../ledger.ts";
import { ConstraintError, type Driver, type Row, type Statement } from "./driver.ts";
import { openDatabase, REFUSAL_PREFIX } from "./schema.ts";

/**
 * A ledger kept in a SQLite file. Each event is stored as its JSON, beside the columns the
 * database's own rules and queries need, and the database refuses an update, a delete, a second
 * start or a second settlement whoever writes to it. The driver is synchronous; the methods
 * resolve at once, behind the promise the Ledger interface asks for.
 */
export class SqliteLedger implements Ledger {
  readonly #driver: Driver;
  readonly #insert: Statement;
  readonly #events: Statement;
  readonly #runs: Statement;
  readonly #runsOf: Statement;
  readonly #reviewed: Statement;
  readonly #reviewedOf: Statement;
  readonly #decide: Statement;
  readonly #decisions: Statement;
  readonly #decisionsOf: Statement;
  readonly #qualify: Statement;
  readonly #qualifications: Statement;
  readonly #qualificationsOf: Statement;
  readonly #recordReplay: Statement;
  readonly #replayRecords: Statement;
  readonly #replayRecordsOf: Statement;

  private constructor(driver: Driver) {
    this.#driver = driver;
    // The seq is computed in the insert itself, so it's read and written under one lock and two
    // connections appending to one run can't both take the same number.
    this.#insert = driver.prepare(
      `INSERT INTO events (run_id, seq, type, population, body)
       SELECT ?, coalesce(max(seq), 0) + 1, ?, ?, ? FROM events WHERE run_id = ?
       RETURNING seq`,
    );
    this.#events = driver.prepare("SELECT seq, body FROM events WHERE run_id = ? ORDER BY seq");
    this.#runs = driver.prepare(
      "SELECT seq, body FROM events WHERE type = 'run_started' ORDER BY id",
    );
    this.#runsOf = driver.prepare(
      "SELECT seq, body FROM events WHERE type = 'run_started' AND population = ? ORDER BY id",
    );
    // Only runs with a review can hold a case, so the rest are never read or parsed.
    const reviewedRuns = (population: string) => `
      SELECT e.run_id, e.seq, e.body
      FROM events AS s JOIN events AS e ON e.run_id = s.run_id
      WHERE s.type = 'run_started' ${population}
        AND EXISTS (SELECT 1 FROM events AS r WHERE r.run_id = s.run_id AND r.type = 'reviewed')
      ORDER BY s.id, e.seq`;
    this.#reviewed = driver.prepare(reviewedRuns(""));
    this.#reviewedOf = driver.prepare(reviewedRuns("AND s.population = ?"));
    this.#decide = driver.prepare(
      `INSERT INTO decisions (population, seq, rung_from, rung_to, body)
       SELECT ?, coalesce(max(seq), 0) + 1, ?, ?, ? FROM decisions WHERE population = ?
       RETURNING seq`,
    );
    this.#decisions = driver.prepare("SELECT seq, body FROM decisions ORDER BY id");
    this.#decisionsOf = driver.prepare(
      "SELECT seq, body FROM decisions WHERE population = ? ORDER BY seq",
    );
    this.#qualify = driver.prepare(
      `INSERT INTO qualifications (population, seq, body)
       SELECT ?, coalesce(max(seq), 0) + 1, ? FROM qualifications WHERE population = ?
       RETURNING seq`,
    );
    this.#qualifications = driver.prepare("SELECT seq, body FROM qualifications ORDER BY id");
    this.#qualificationsOf = driver.prepare(
      "SELECT seq, body FROM qualifications WHERE population = ? ORDER BY seq",
    );
    this.#recordReplay = driver.prepare(
      `INSERT INTO replay_records (population, seq, body)
       SELECT ?, coalesce(max(seq), 0) + 1, ? FROM replay_records WHERE population = ?
       RETURNING seq`,
    );
    this.#replayRecords = driver.prepare("SELECT seq, body FROM replay_records ORDER BY id");
    this.#replayRecordsOf = driver.prepare(
      "SELECT seq, body FROM replay_records WHERE population = ? ORDER BY seq",
    );
  }

  /** Opens the ledger in a file, creating and migrating it as needed; `:memory:` for none. */
  static open(path: string): SqliteLedger {
    return new SqliteLedger(openDatabase(path));
  }

  /** Closes the database. The ledger can't be used after. */
  close(): void {
    this.#driver.close();
  }

  async append(event: LedgerEvent): Promise<StoredEvent> {
    return this.#insertEvent(parseEvent(event));
  }

  async appendAll(events: readonly LedgerEvent[]): Promise<readonly StoredEvent[]> {
    // Parsed before the transaction, so a malformed event never takes the write lock; inside
    // it, the database's own rules refuse, and a refusal rolls back every insert before it.
    const parsed = events.map(parseEvent);
    return this.#driver.transaction(() => parsed.map((event) => this.#insertEvent(event)));
  }

  #insertEvent(next: LedgerEvent): StoredEvent {
    const population = next.type === "run_started" ? next.population : null;
    let row: Row | undefined;
    try {
      row = this.#insert.get(next.runId, next.type, population, JSON.stringify(next), next.runId);
    } catch (error) {
      throw refusalFor(error, next.runId) ?? error;
    }
    return deepFreeze({ ...next, seq: Number(row?.seq) }) as StoredEvent;
  }

  async events(runId: string): Promise<readonly StoredEvent[]> {
    return this.#events.all(runId).map(storedEvent);
  }

  async runs(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredEventOf<"run_started">[]> {
    const rows =
      filter.population === undefined ? this.#runs.all() : this.#runsOf.all(filter.population);
    return rows.map(storedEvent) as StoredEventOf<"run_started">[];
  }

  async cases(filter: { readonly population?: string } = {}): Promise<readonly LabeledCase[]> {
    const rows =
      filter.population === undefined
        ? this.#reviewed.all()
        : this.#reviewedOf.all(filter.population);
    // Rows arrive grouped by run, in the order runs started.
    const byRun = new Map<unknown, StoredEvent[]>();
    for (const row of rows) {
      const history = byRun.get(row.run_id);
      if (history === undefined) byRun.set(row.run_id, [storedEvent(row)]);
      else history.push(storedEvent(row));
    }
    return [...byRun.values()].flatMap((history) => casesOf(history));
  }

  async decide(decision: Decision): Promise<StoredDecision> {
    const parsed = decisionSchema.safeParse(decision);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a decision: ${parsed.error.message}`);
    }
    const next = parsed.data;
    let row: Row | undefined;
    try {
      row = this.#decide.get(
        next.population,
        next.from,
        next.to,
        JSON.stringify(next),
        next.population,
      );
    } catch (error) {
      if (error instanceof ConstraintError && error.message === `${REFUSAL_PREFIX}stale_decision`) {
        throw new LedgerRefusal(
          "stale_decision",
          `Population "${next.population}" is at ${await this.rungOf(next.population)}, not ${next.from}`,
        );
      }
      throw error;
    }
    return deepFreeze({ ...next, seq: Number(row?.seq) }) as StoredDecision;
  }

  async decisions(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredDecision[]> {
    const rows =
      filter.population === undefined
        ? this.#decisions.all()
        : this.#decisionsOf.all(filter.population);
    return rows.map(storedDecision);
  }

  async rungOf(population: string): Promise<Rung> {
    return (await this.decisions({ population })).at(-1)?.to ?? "assist";
  }

  async qualify(qualification: Qualification): Promise<StoredQualification> {
    const parsed = qualificationSchema.safeParse(qualification);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a qualification: ${parsed.error.message}`);
    }
    const next = parsed.data;
    const row = this.#qualify.get(next.population, JSON.stringify(next), next.population);
    return deepFreeze({ ...next, seq: Number(row?.seq) }) as StoredQualification;
  }

  async qualifications(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredQualification[]> {
    const rows =
      filter.population === undefined
        ? this.#qualifications.all()
        : this.#qualificationsOf.all(filter.population);
    return rows.map((row) => {
      const made = storedQualificationSchema.parse({
        ...JSON.parse(String(row.body)),
        seq: row.seq,
      });
      return deepFreeze(made) as StoredQualification;
    });
  }

  async recordReplay(record: ReplayRecord): Promise<StoredReplayRecord> {
    const parsed = replayRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a replay record: ${parsed.error.message}`);
    }
    const next = parsed.data;
    const row = this.#recordReplay.get(next.population, JSON.stringify(next), next.population);
    return deepFreeze({ ...next, seq: Number(row?.seq) }) as StoredReplayRecord;
  }

  async replayRecords(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredReplayRecord[]> {
    const rows =
      filter.population === undefined
        ? this.#replayRecords.all()
        : this.#replayRecordsOf.all(filter.population);
    return rows.map((row) => {
      const made = storedReplayRecordSchema.parse({
        ...JSON.parse(String(row.body)),
        seq: row.seq,
      });
      return deepFreeze(made) as StoredReplayRecord;
    });
  }
}

function parseEvent(event: LedgerEvent): LedgerEvent {
  const parsed = ledgerEventSchema.safeParse(event);
  if (!parsed.success) {
    throw new LedgerRefusal("invalid_event", `Not a ledger event: ${parsed.error.message}`);
  }
  return parsed.data;
}

/** Parses a stored decision on the way out, as events are. */
function storedDecision(row: Row): StoredDecision {
  const decision = storedDecisionSchema.parse({ ...JSON.parse(String(row.body)), seq: row.seq });
  return deepFreeze(decision) as StoredDecision;
}

/** Parses a stored row on the way out, so a row the schema no longer accepts fails loudly. */
function storedEvent(row: Row): StoredEvent {
  const event = storedEventSchema.parse({ ...JSON.parse(String(row.body)), seq: row.seq });
  return deepFreeze(event) as StoredEvent;
}

const REFUSALS: Partial<Record<string, { code: LedgerRefusalCode; message: string }>> = {
  unknown_run: { code: "unknown_run", message: "hasn't started" },
  run_exists: { code: "run_exists", message: "has already started" },
  already_settled: { code: "already_settled", message: "has already settled" },
  replay_run: { code: "replay_run", message: REPLAY_RUN },
  not_replay: { code: "not_replay", message: NOT_REPLAY },
};

/** The LedgerRefusal a database refusal stands for, with the in-memory ledger's wording. */
function refusalFor(error: unknown, runId: string): LedgerRefusal | undefined {
  if (!(error instanceof ConstraintError) || !error.message.startsWith(REFUSAL_PREFIX)) {
    return undefined;
  }
  const refusal = REFUSALS[error.message.slice(REFUSAL_PREFIX.length)];
  return refusal && new LedgerRefusal(refusal.code, `Run "${runId}" ${refusal.message}`);
}
