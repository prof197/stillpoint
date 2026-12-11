import { casesOf, type LabeledCase } from "./cases.ts";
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
} from "./events.ts";
import { deepFreeze } from "./freeze.ts";
import { type Ledger, LedgerRefusal, NOT_REPLAY, REPLAY_RUN, type Rung } from "./ledger.ts";

/**
 * A ledger held in memory: for tests, for the loop before a database is wired, and as the
 * reference the SQLite ledger must agree with. Events are parsed on the way in and deep-frozen
 * copies are handed out, so no caller can change what was recorded.
 */
export class MemoryLedger implements Ledger {
  readonly #byRun = new Map<string, StoredEvent[]>();
  readonly #starts: StoredEventOf<"run_started">[] = [];
  readonly #decisions: StoredDecision[] = [];
  readonly #qualifications: StoredQualification[] = [];
  readonly #replayRecords: StoredReplayRecord[] = [];

  async append(event: LedgerEvent): Promise<StoredEvent> {
    const [stored] = await this.appendAll([event]);
    return stored as StoredEvent;
  }

  async appendAll(events: readonly LedgerEvent[]): Promise<readonly StoredEvent[]> {
    // Every event is judged against the ledger as the ones before it in the batch would leave
    // it, and only then is any of them kept, so a refusal writes nothing.
    const lengths = new Map<string, number>();
    const settled = new Set<string>();
    const replays = new Set<string>();
    const stored: StoredEvent[] = [];
    for (const event of events) {
      const parsed = ledgerEventSchema.safeParse(event);
      if (!parsed.success) {
        throw new LedgerRefusal("invalid_event", `Not a ledger event: ${parsed.error.message}`);
      }
      const next = parsed.data;
      const history = this.#byRun.get(next.runId);
      const length = lengths.get(next.runId) ?? history?.length ?? 0;
      if (next.type === "run_started") {
        if (length > 0) {
          throw new LedgerRefusal("run_exists", `Run "${next.runId}" has already started`);
        }
      } else if (length === 0) {
        throw new LedgerRefusal("unknown_run", `Run "${next.runId}" hasn't started`);
      } else if (
        next.type === "settled" &&
        (settled.has(next.runId) || history?.some((e) => e.type === "settled"))
      ) {
        throw new LedgerRefusal("already_settled", `Run "${next.runId}" has already settled`);
      }
      if (next.type !== "run_started") {
        const start = history?.[0];
        const replay =
          replays.has(next.runId) ||
          (start?.type === "run_started" && start.replayOf !== undefined);
        if (replay && (next.type === "settled" || next.type === "reviewed")) {
          throw new LedgerRefusal("replay_run", `Run "${next.runId}" ${REPLAY_RUN}`);
        }
        if (!replay && next.type === "replay_scored") {
          throw new LedgerRefusal("not_replay", `Run "${next.runId}" ${NOT_REPLAY}`);
        }
      } else if (next.replayOf !== undefined) {
        replays.add(next.runId);
      }
      if (next.type === "settled") settled.add(next.runId);
      lengths.set(next.runId, length + 1);
      stored.push(deepFreeze({ ...next, seq: length + 1 }) as StoredEvent);
    }
    for (const event of stored) {
      const history = this.#byRun.get(event.runId);
      if (history === undefined) {
        this.#byRun.set(event.runId, [event]);
        this.#starts.push(event as StoredEventOf<"run_started">);
      } else {
        history.push(event);
      }
    }
    return stored;
  }

  async events(runId: string): Promise<readonly StoredEvent[]> {
    return [...(this.#byRun.get(runId) ?? [])];
  }

  async runs(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredEventOf<"run_started">[]> {
    return this.#starts.filter(
      (start) => filter.population === undefined || start.population === filter.population,
    );
  }

  async cases(filter: { readonly population?: string } = {}): Promise<readonly LabeledCase[]> {
    const starts = await this.runs(filter);
    return starts.flatMap((start) => casesOf(this.#byRun.get(start.runId) ?? []));
  }

  async decide(decision: Decision): Promise<StoredDecision> {
    const parsed = decisionSchema.safeParse(decision);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a decision: ${parsed.error.message}`);
    }
    const next = parsed.data;
    const made = await this.decisions({ population: next.population });
    const rung = made.at(-1)?.to ?? "assist";
    if (next.from !== rung) {
      throw new LedgerRefusal(
        "stale_decision",
        `Population "${next.population}" is at ${rung}, not ${next.from}`,
      );
    }
    const stored = deepFreeze({ ...next, seq: made.length + 1 }) as StoredDecision;
    this.#decisions.push(stored);
    return stored;
  }

  async decisions(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredDecision[]> {
    return this.#decisions.filter(
      (decision) => filter.population === undefined || decision.population === filter.population,
    );
  }

  async rungOf(population: string): Promise<Rung> {
    return (await this.decisions({ population })).at(-1)?.to ?? "assist";
  }

  async qualify(qualification: Qualification): Promise<StoredQualification> {
    const parsed = qualificationSchema.safeParse(qualification);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a qualification: ${parsed.error.message}`);
    }
    const made = await this.qualifications({ population: parsed.data.population });
    const stored = deepFreeze({ ...parsed.data, seq: made.length + 1 }) as StoredQualification;
    this.#qualifications.push(stored);
    return stored;
  }

  async qualifications(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredQualification[]> {
    return this.#qualifications.filter(
      (made) => filter.population === undefined || made.population === filter.population,
    );
  }

  async recordReplay(record: ReplayRecord): Promise<StoredReplayRecord> {
    const parsed = replayRecordSchema.safeParse(record);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a replay record: ${parsed.error.message}`);
    }
    const made = await this.replayRecords({ population: parsed.data.population });
    const stored = deepFreeze({ ...parsed.data, seq: made.length + 1 }) as StoredReplayRecord;
    this.#replayRecords.push(stored);
    return stored;
  }

  async replayRecords(
    filter: { readonly population?: string } = {},
  ): Promise<readonly StoredReplayRecord[]> {
    return this.#replayRecords.filter(
      (made) => filter.population === undefined || made.population === filter.population,
    );
  }
}
