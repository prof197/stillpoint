import { describe, expect, it } from "vitest";
import { hashJson } from "../contract/index.ts";
import type { LedgerEvent, LedgerEventOf } from "./events.ts";
import { type Ledger, LedgerRefusal, type LedgerRefusalCode } from "./ledger.ts";

/**
 * The behavior every Ledger must have, as a Vitest suite. The in-memory ledger runs it, and so
 * does each storage-backed one, so they can't drift apart. `make` returns an empty ledger.
 */
export function describeLedgerConformance(name: string, make: () => Ledger): void {
  describe(`${name} conforms to Ledger`, () => {
    it("numbers each run's events from 1 and reads them back as appended", async () => {
      const ledger = make();
      const appended = await appendAll(ledger, sampleRun("run-001"));
      expect(appended.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(await ledger.events("run-001")).toEqual(
        sampleRun("run-001").map((event, i) => ({ ...event, seq: i + 1 })),
      );
    });

    it("keeps runs apart", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await ledger.append(start("run-002", "other@1"));
      await ledger.append(lookup("run-002"));
      expect((await ledger.events("run-001")).map((e) => e.seq)).toEqual([1]);
      expect((await ledger.events("run-002")).map((e) => e.seq)).toEqual([1, 2]);
      expect(await ledger.events("run-404")).toEqual([]);
    });

    it("lists runs in the order they started, by population when asked", async () => {
      const ledger = make();
      await ledger.append(start("run-b"));
      await ledger.append(start("run-a", "other@1"));
      await ledger.append(start("run-c"));
      expect((await ledger.runs()).map((r) => r.runId)).toEqual(["run-b", "run-a", "run-c"]);
      expect((await ledger.runs({ population: "toy@1" })).map((r) => r.runId)).toEqual([
        "run-b",
        "run-c",
      ]);
    });

    it("starts every population at assist", async () => {
      expect(await make().rungOf("toy@1")).toBe("assist");
    });

    it("refuses an event for a run that hasn't started", async () => {
      await expectRefusal(make().append(lookup("run-404")), "unknown_run");
    });

    it("refuses to start a run twice", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await expectRefusal(ledger.append(start("run-001")), "run_exists");
      expect(await ledger.runs()).toHaveLength(1);
    });

    it("settles a run once", async () => {
      const ledger = make();
      await appendAll(ledger, sampleRun("run-001"));
      await expectRefusal(ledger.append(settle("run-001")), "already_settled");
      expect((await ledger.events("run-001")).filter((e) => e.type === "settled")).toHaveLength(1);
    });

    it("refuses a malformed event and writes nothing", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      const bad = { ...lookup("run-001"), at: "yesterday" } as LedgerEvent;
      await expectRefusal(ledger.append(bad), "invalid_event");
      const notJson = {
        ...lookup("run-001"),
        args: { when: new Date(0) },
      } as unknown as LedgerEvent;
      await expectRefusal(ledger.append(notJson), "invalid_event");
      expect(await ledger.events("run-001")).toHaveLength(1);
    });

    it("can't be changed through what it was given or what it returns", async () => {
      const ledger = make();
      const event = start("run-001");
      const stored = await ledger.append(event);
      (event.input as { tripId: string }).tripId = "changed";
      expect(() => {
        (stored as { runId: string }).runId = "changed";
      }).toThrow();
      const [read] = await ledger.events("run-001");
      expect(() => {
        (read?.by as { kind: string }).kind = "person";
      }).toThrow();
      expect(await ledger.events("run-001")).toEqual([{ ...start("run-001"), seq: 1 }]);
    });
  });
}

async function expectRefusal(append: Promise<unknown>, code: LedgerRefusalCode): Promise<void> {
  const error = await append.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, `expected a LedgerRefusal with code ${code}`).toBeInstanceOf(LedgerRefusal);
  expect((error as LedgerRefusal).code).toBe(code);
}

/** Appends events one at a time, in order, as a run would. */
async function appendAll(ledger: Ledger, events: readonly LedgerEvent[]) {
  const stored = [];
  for (const event of events) stored.push(await ledger.append(event));
  return stored;
}

const agent = { kind: "agent" } as const;
const content = { tripId: "trip-001", receipts: [{ payer: "alpha", cents: 3000 }] };

function start(runId: string, population = "toy@1"): LedgerEventOf<"run_started"> {
  return {
    type: "run_started",
    runId,
    at: "2026-08-01T09:00:00Z",
    by: agent,
    contract: { name: "toy", version: 1 },
    stillpoint: "0.0.0",
    input: { tripId: "trip-001" },
    client: { name: "example-client", version: "1.2.0" },
    label: "trial",
    population,
    blockedSubmitLimit: 3,
  };
}

function lookup(runId: string): LedgerEventOf<"lookup_called"> {
  return {
    type: "lookup_called",
    runId,
    at: "2026-08-01T09:00:01Z",
    by: agent,
    lookup: "get_expenses",
    args: { tripId: "trip-001" },
    result: { ok: true, sourceId: "expenses", content, contentHash: hashJson(content) },
  };
}

function settle(runId: string): LedgerEventOf<"settled"> {
  return {
    type: "settled",
    runId,
    at: "2026-08-01T09:05:00Z",
    by: { kind: "person", name: "reviewer-one" },
    offerSeq: 3,
    values: { total: 3000 },
    via: { type: "reviewed", seq: 4 },
  };
}

/** A whole run: start, a failed and a recorded lookup, an offer, approval, settlement. */
function sampleRun(runId: string): LedgerEvent[] {
  const draft = { values: { total: 3000 }, citations: { total: [{ source: "expenses" }] } };
  return [
    start(runId),
    {
      type: "lookup_called",
      runId,
      at: "2026-08-01T09:00:01Z",
      by: agent,
      lookup: "get_expenses",
      args: { tripId: "trip-404" },
      result: { ok: false, error: 'No trip has the id "trip-404".' },
    },
    {
      type: "offer_made",
      runId,
      at: "2026-08-01T09:01:00Z",
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    },
    {
      type: "reviewed",
      runId,
      at: "2026-08-01T09:04:00Z",
      by: { kind: "person", name: "reviewer-one" },
      action: "approve",
      offerSeq: 3,
      verdicts: [],
      changes: [],
    },
    settle(runId),
  ];
}
