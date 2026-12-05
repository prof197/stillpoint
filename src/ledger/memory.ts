import { casesOf, type LabeledCase } from "./cases.ts";
import {
  type LedgerEvent,
  ledgerEventSchema,
  type StoredEvent,
  type StoredEventOf,
} from "./events.ts";
import { deepFreeze } from "./freeze.ts";
import { type Ledger, LedgerRefusal, type Rung } from "./ledger.ts";

/**
 * A ledger held in memory: for tests, for the loop before a database is wired, and as the
 * reference the SQLite ledger must agree with. Events are parsed on the way in and deep-frozen
 * copies are handed out, so no caller can change what was recorded.
 */
export class MemoryLedger implements Ledger {
  readonly #byRun = new Map<string, StoredEvent[]>();
  readonly #starts: StoredEventOf<"run_started">[] = [];

  async append(event: LedgerEvent): Promise<StoredEvent> {
    const parsed = ledgerEventSchema.safeParse(event);
    if (!parsed.success) {
      throw new LedgerRefusal("invalid_event", `Not a ledger event: ${parsed.error.message}`);
    }
    const next = parsed.data;
    const history = this.#byRun.get(next.runId);
    if (next.type === "run_started") {
      if (history !== undefined) {
        throw new LedgerRefusal("run_exists", `Run "${next.runId}" has already started`);
      }
    } else if (history === undefined) {
      throw new LedgerRefusal("unknown_run", `Run "${next.runId}" hasn't started`);
    } else if (next.type === "settled" && history.some((e) => e.type === "settled")) {
      throw new LedgerRefusal("already_settled", `Run "${next.runId}" has already settled`);
    }
    const stored = deepFreeze({ ...next, seq: (history?.length ?? 0) + 1 }) as StoredEvent;
    if (history === undefined) {
      this.#byRun.set(next.runId, [stored]);
      this.#starts.push(stored as StoredEventOf<"run_started">);
    } else {
      history.push(stored);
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

  async rungOf(_population: string): Promise<Rung> {
    // Rung decisions arrive with promotion; until then every population is at assist.
    return "assist";
  }
}
