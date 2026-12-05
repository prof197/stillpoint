import type { LedgerEvent, StoredEvent, StoredEventOf } from "./events.ts";

/** How much review a population gets: every run at assist, only flagged ones at auto. */
export type Rung = "assist" | "auto";

/**
 * The append-only record of every run. It has no way to change or remove an event: it only
 * appends and reads. Calls are synchronous, as the SQLite drivers it targets are, so the loop
 * stays a plain function of its history.
 */
export interface Ledger {
  /**
   * Appends one event to its run and returns it as stored, numbered within the run. Throws
   * LedgerRefusal when the event is malformed, names a run that hasn't started, starts a run a
   * second time, or settles a run that has already settled.
   */
  append(event: LedgerEvent): StoredEvent;
  /** One run's history, in the order it was appended; empty for an unknown run. */
  events(runId: string): readonly StoredEvent[];
  /** Every run's start, in the order runs started, optionally for one population. */
  runs(filter?: { readonly population?: string }): readonly StoredEventOf<"run_started">[];
  /** The rung a population is at. Every population starts at assist. */
  rungOf(population: string): Rung;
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
