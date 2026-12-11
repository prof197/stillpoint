import type { LabeledCase } from "./cases.ts";
import type {
  Decision,
  LedgerEvent,
  Qualification,
  ReplayRecord,
  Rung,
  StoredDecision,
  StoredEvent,
  StoredEventOf,
  StoredQualification,
  StoredReplayRecord,
} from "./events.ts";

export type { Rung } from "./events.ts";

/**
 * The append-only record of every run and every rung decision. It has no way to change or
 * remove anything: it only appends and reads. Calls return promises, so a ledger can be backed
 * by a network database as well as by a local file; the in-memory and SQLite ledgers resolve at
 * once.
 */
export interface Ledger {
  /**
   * Appends one event to its run and resolves to it as stored, numbered within the run. Rejects
   * with LedgerRefusal when the event is malformed, names a run that hasn't started, starts a run a
   * second time, settles a run that has already settled, reviews or settles a replay run, or
   * scores a run that isn't a replay as one. Nothing is written when it rejects.
   */
  append(event: LedgerEvent): Promise<StoredEvent>;
  /**
   * Appends several events, to one run or to several, all or none, and resolves to them as
   * stored, in order. A chain settles together, so a refusal part way must leave none of its
   * settlements behind. Each event is held to `append`'s rules as the events before it in the
   * batch leave the ledger; on the first refusal it rejects with that LedgerRefusal, naming the
   * event's run, and nothing is written.
   */
  appendAll(events: readonly LedgerEvent[]): Promise<readonly StoredEvent[]>;
  /** One run's history, in the order it was appended; empty for an unknown run. */
  events(runId: string): Promise<readonly StoredEvent[]>;
  /** Every run's start, in the order runs started, optionally for one population. */
  runs(filter?: { readonly population?: string }): Promise<readonly StoredEventOf<"run_started">[]>;
  /**
   * Every person's review as a labeled case, derived from its run's events by `casesOf`: runs in
   * the order they started, each run's cases in the order it was reviewed, optionally for one
   * population.
   */
  cases(filter?: { readonly population?: string }): Promise<readonly LabeledCase[]>;
  /**
   * Records a person's decision about a population's rung and resolves to it as stored, numbered
   * within its population. Rejects with LedgerRefusal when the decision is malformed (an action
   * its rungs don't fit, or a case whose hash isn't its content's), or when its `from` isn't the
   * rung the population is at, which means it was made on a stale view. Nothing is written when
   * it rejects.
   */
  decide(decision: Decision): Promise<StoredDecision>;
  /** Every decision, in the order made, optionally for one population. */
  decisions(filter?: { readonly population?: string }): Promise<readonly StoredDecision[]>;
  /** The rung a population is at: where its latest decision left it, and assist before any. */
  rungOf(population: string): Promise<Rung>;
  /**
   * Records a fulfiller's replay of the generated evals for its population, numbered within it.
   * Rejects with LedgerRefusal when the record is malformed, and writes nothing.
   */
  qualify(qualification: Qualification): Promise<StoredQualification>;
  /** Every qualification, in the order recorded, optionally for one population. */
  qualifications(filter?: {
    readonly population?: string;
  }): Promise<readonly StoredQualification[]>;
  /**
   * Records one pass of a replay over captured cases, numbered within its replay population.
   * Rejects with LedgerRefusal when the record is malformed, and writes nothing.
   */
  recordReplay(record: ReplayRecord): Promise<StoredReplayRecord>;
  /** Every replay record, in the order recorded, optionally for one replay population. */
  replayRecords(filter?: { readonly population?: string }): Promise<readonly StoredReplayRecord[]>;
}

/** The reading half of a ledger: everything but appending events and recording decisions. */
export type ReadonlyLedger = Omit<
  Ledger,
  "append" | "appendAll" | "decide" | "qualify" | "recordReplay"
>;

/**
 * A view of a ledger that can only read. What reads the ledger to suggest a change, such as the
 * readings, takes this rather than the ledger, so it can't record anything on its own even by a
 * cast: the view holds no reference a caller could append through.
 */
export function readOnly(ledger: ReadonlyLedger): ReadonlyLedger {
  return Object.freeze({
    events: (runId: string) => ledger.events(runId),
    runs: (filter?: { readonly population?: string }) => ledger.runs(filter),
    cases: (filter?: { readonly population?: string }) => ledger.cases(filter),
    decisions: (filter?: { readonly population?: string }) => ledger.decisions(filter),
    rungOf: (population: string) => ledger.rungOf(population),
    qualifications: (filter?: { readonly population?: string }) => ledger.qualifications(filter),
    replayRecords: (filter?: { readonly population?: string }) => ledger.replayRecords(filter),
  });
}

export type LedgerRefusalCode =
  | "invalid_event"
  | "unknown_run"
  | "run_exists"
  | "already_settled"
  /** A decision whose `from` isn't the rung its population is at. */
  | "stale_decision"
  /** A review or settlement of a replay run, which only replay scores label. */
  | "replay_run"
  /** A replay score on a run that isn't a replay. */
  | "not_replay";

/** How every ledger words its replay refusals, after the run's id. */
export const REPLAY_RUN = "is a replay, which is scored and never reviewed or settled";
export const NOT_REPLAY = "isn't a replay, so it has no replay score";

/** Why a ledger refused an append. Nothing is written when it throws. */
export class LedgerRefusal extends Error {
  readonly code: LedgerRefusalCode;

  constructor(code: LedgerRefusalCode, message: string) {
    super(message);
    this.name = "LedgerRefusal";
    this.code = code;
  }
}
