import { describe, expect, it } from "vitest";
import { casesOf, sourcesOfCase } from "./cases.ts";
import { type Draft, type LedgerEvent, ledgerEventSchema, type StoredEvent } from "./events.ts";

const agent = { kind: "agent" } as const;
const person = { kind: "person", name: "reviewer-one" } as const;
const at = "2026-08-01T09:00:00Z";
type Values = Draft["values"];

/** Numbers events from 1, as a ledger stores them. */
function history(...events: LedgerEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ ...event, seq: i + 1 }));
}

const start: LedgerEvent = {
  type: "run_started",
  runId: "run-001",
  at,
  by: agent,
  contract: { name: "toy", version: 1 },
  stillpoint: "0.0.0",
  input: { tripId: "trip-001" },
  population: "toy@1",
  blockedSubmitLimit: 3,
  idleLimitHours: 24,
};

function offer(by: LedgerEvent["by"], values: Values): LedgerEvent {
  const draft = { values, citations: {} };
  return {
    type: "offer_made",
    runId: "run-001",
    at,
    by,
    sent: draft,
    supplied: [],
    draft,
    validation: { outcome: "valid", findings: [], missing: [] },
  };
}

function review(by: typeof person, action: "approve" | "correct" | "reject"): LedgerEvent {
  return { type: "reviewed", runId: "run-001", at, by, action, verdicts: [], changes: [] };
}

function settled(seq: number, values: Values): LedgerEvent {
  return {
    type: "settled",
    runId: "run-001",
    at,
    by: person,
    offerSeq: 2,
    values,
    via: { type: "reviewed", seq },
  };
}

function failedLookup(tripId: string): LedgerEvent {
  return {
    type: "lookup_called",
    runId: "run-001",
    at,
    by: agent,
    lookup: "get_expenses",
    args: { tripId },
    result: { ok: false, error: "No such trip." },
  };
}

describe("casesOf", () => {
  it("finds no case in a history without a start", () => {
    expect(casesOf([])).toEqual([]);
  });

  it("can't be handed a review recorded as the agent's, since the ledger refuses one", () => {
    const byAgent = { ...review(person, "approve"), by: agent };
    expect(ledgerEventSchema.safeParse(byAgent).success).toBe(false);
  });

  it("compares the agent's last offer before the review, not a person's or a later one", () => {
    const [labeled] = casesOf(
      history(
        start,
        offer(agent, { total: 1 }),
        offer(agent, { total: 2 }),
        offer(person, { total: 3 }),
        review(person, "correct"),
        settled(5, { total: 3 }),
        offer(agent, { total: 4 }),
      ),
    );
    expect(labeled?.agentOfferSeq).toBe(3);
    expect(labeled?.agentValues).toEqual({ total: 2 });
  });

  it("keeps only the lookups made before the review", () => {
    const [labeled] = casesOf(
      history(start, failedLookup("trip-001"), review(person, "reject"), failedLookup("trip-002")),
    );
    expect(labeled?.lookups.map((call) => call.args)).toEqual([{ tripId: "trip-001" }]);
  });

  it("counts a field as changed by its value, not its key order, and counts a dropped field", () => {
    const [labeled] = casesOf(
      history(
        start,
        offer(agent, { split: { alpha: 1, beta: 2 }, note: "x", total: 3 }),
        review(person, "correct"),
        settled(3, { total: 4, split: { beta: 2, alpha: 1 } }),
      ),
    );
    expect(labeled?.changedFields).toEqual(["note", "total"]);
  });

  it("counts every accepted field as changed when the agent never offered", () => {
    const [labeled] = casesOf(
      history(start, review(person, "correct"), settled(2, { total: 3, payer: "alpha" })),
    );
    expect(labeled).not.toHaveProperty("agentOfferSeq");
    expect(labeled?.agentValues).toEqual({});
    expect(labeled?.changedFields).toEqual(["payer", "total"]);
  });
});

describe("a downstream run's case", () => {
  const link = {
    dependency: "trips",
    runId: "run-000",
    offerSeq: 3,
    values: { balances: { alice: 500 } },
    sourceId: "upstream-trips-1",
    requirePriorSettlement: false,
  };
  const refilled = { ...link, offerSeq: 6, values: { balances: { alice: 400 } } };
  const downstream: LedgerEvent = { ...start, input: { trips: [link.values] }, upstream: [link] };

  it("holds the input and links as the review saw them, after a refill", () => {
    const events = history(
      downstream,
      offer(agent, { net: 500 }),
      {
        type: "upstream_changed",
        runId: "run-001",
        at,
        by: person,
        upstream: [refilled],
        input: { trips: [refilled.values] },
      },
      review(person, "approve"),
    );
    const [labeled] = casesOf(events);
    expect(labeled?.input).toEqual({ trips: [refilled.values] });
    expect(labeled?.upstream).toEqual([refilled]);
  });

  it("lists its upstream values first among the sources it could cite", () => {
    const [labeled] = casesOf(
      history(downstream, offer(agent, { net: 500 }), review(person, "approve")),
    );
    expect(labeled && sourcesOfCase(labeled)).toEqual([
      {
        id: "upstream-trips-1",
        kind: "upstream",
        dependency: "trips",
        runId: "run-000",
        content: { balances: { alice: 500 } },
      },
    ]);
  });

  it("leaves the links out of a case whose run has no dependency", () => {
    const [labeled] = casesOf(history(start, offer(agent, { net: 0 }), review(person, "approve")));
    expect(labeled).not.toHaveProperty("upstream");
  });
});
