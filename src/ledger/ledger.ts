import type { LabeledCase } from "./cases.ts";
import type { LedgerEvent, StoredEvent, StoredEventOf } from "./events.ts";

/** How much review a population gets: every run at assist, only flagged ones at auto. */
export type Rung = "assist" | "auto";

/**
 * The append-only record of every run. It has no way to change or remove an event: it only
 * appends and reads. Calls return promises, so a ledger can be backed by a network database as
 * well as by a local file; the in-memory and SQLite ledgers resolve at once.
 */
export interface Ledger {
  /**
   * Appends one event to its run and resolves to it as stored, numbered within the run. Rejects
   * with LedgerRefusal when the event is malformed, names a run that hasn't started, starts a run a
   * second time, or settles a run that has already settled. Nothing is written when it rejects.
   */
  append(event: LedgerEvent): Promise<StoredEvent>;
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
  /** The rung a population is at. Every population starts at assist. */
  rungOf(population: string): Promise<Rung>;
}

export type LedgerRefusalCode = "invalid_event" | "unknown_run" | "run_exists" | "already_settled";

/** Why a ledger refused an append. Nothing is written when it throws. */
export class LedgerRefusal extends Error {
  readonly code: LedgerRefusalCode;

  constructor(code: LedgerRefusalCode, message: string) {
    super(message);
    this.name = "LedgerRefusal";
    this.code = code;
  }
}
