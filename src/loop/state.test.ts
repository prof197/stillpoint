import { describe, expect, it } from "vitest";
import type { LedgerEvent, StoredEvent, UpstreamLink } from "../ledger/index.ts";
import { foldRun, sourcesAt } from "./state.ts";

const at = "2026-08-01T09:00:00Z";
const agent = { kind: "agent" } as const;
const person = { kind: "person", name: "reviewer-one" } as const;

function history(...events: LedgerEvent[]): StoredEvent[] {
  return events.map((event, i) => ({ ...event, seq: i + 1 }));
}

const link = (runId: string, alice: number): UpstreamLink => ({
  dependency: "trips",
  runId,
  offerSeq: 3,
  values: { balances: { alice } },
  sourceId: `upstream-trips-${runId.slice(-1)}`,
  requirePriorSettlement: false,
});

const start: LedgerEvent = {
  type: "run_started",
  runId: "run-009",
  at,
  by: agent,
  contract: { name: "settle_up", version: 1 },
  stillpoint: "0.0.0",
  input: { trips: [{ balances: { alice: 500 } }, { balances: { alice: 100 } }] },
  population: "settle_up@1",
  blockedSubmitLimit: 3,
  idleLimitHours: 24,
  upstream: [link("run-001", 500), link("run-002", 100)],
};

const lookup: LedgerEvent = {
  type: "lookup_called",
  runId: "run-009",
  at,
  by: agent,
  lookup: "get_contacts",
  args: {},
  result: { ok: true, sourceId: "get_contacts-1", content: [], contentHash: "0".repeat(64) },
};

const refill: LedgerEvent = {
  type: "upstream_changed",
  runId: "run-009",
  at,
  by: person,
  upstream: [link("run-001", 400), link("run-002", 100)],
  input: { trips: [{ balances: { alice: 400 } }, { balances: { alice: 100 } }] },
};

describe("a run with upstream runs", () => {
  it("can cite each upstream run's values, ahead of its lookups", () => {
    const state = foldRun(history(start, lookup));
    expect(state?.sources.map((source) => source.id)).toEqual([
      "upstream-trips-1",
      "upstream-trips-2",
      "get_contacts-1",
    ]);
    expect(state?.sources[0]).toEqual({
      id: "upstream-trips-1",
      kind: "upstream",
      dependency: "trips",
      runId: "run-001",
      content: { balances: { alice: 500 } },
    });
    expect(state?.input).toEqual((start as { input: unknown }).input);
  });

  it("takes the refilled input and values after an upstream correction, from then on", () => {
    const state = foldRun(history(start, lookup, refill));
    expect(state?.input).toEqual((refill as { input: unknown }).input);
    expect(state?.upstream.map((l) => l.values)).toEqual([
      { balances: { alice: 400 } },
      { balances: { alice: 100 } },
    ]);
    expect(state?.sources.map((source) => source.content)).toEqual([
      { balances: { alice: 400 } },
      { balances: { alice: 100 } },
      [],
    ]);
    // What an offer made before the refill was judged on stays as it was.
    expect(state && sourcesAt(state, 2)[0]?.content).toEqual({ balances: { alice: 500 } });
  });

  it("has no upstream runs when it names none", () => {
    const { upstream: _, ...alone } = start as Extract<LedgerEvent, { type: "run_started" }>;
    expect(foldRun(history(alone))?.upstream).toEqual([]);
  });
});
