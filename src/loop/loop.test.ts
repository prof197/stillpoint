import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineContract,
  derived,
  extracted,
  hashJson,
  list,
  lookup,
  STILLPOINT_VERSION,
} from "../contract/index.ts";
import { MemoryLedger, type Rung, type StoredEvent } from "../ledger/index.ts";
import { type OfferInput, RunError, type RunErrorCode } from "./api.ts";
import { createLoop } from "./loop.ts";

const ORDERS: Record<string, { customer: string; total: number }> = {
  "order-001": { customer: "Customer 1", total: 3000 },
  "order-002": { customer: "Customer 2", total: 3050 },
};

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: async ({ orderId }) => {
    const order = ORDERS[orderId];
    if (order === undefined) throw new Error(`No order ${orderId}`);
    return order;
  },
});

const getBroken = lookup({
  name: "get_broken",
  description: "Returns what its schema doesn't allow.",
  input: z.object({}),
  output: z.object({ customer: z.string() }),
  run: () => ({ customer: 1 }) as unknown as { customer: string },
});

const contract = defineContract({
  name: "toy_order",
  version: 2,
  source: import.meta.url,
  description: "The customer and total of one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder, getBroken],
  fields: {
    customer: extracted(z.string().describe("The customer's name, as the order gives it.")),
    total: derived(z.number().int()),
    tags: list({ label: derived(z.string().describe("A short tag.")) }),
  },
  checks: [
    {
      id: "total_matches_order",
      severity: "blocker",
      covers: ["total"],
      gate: true,
      run: (v, context) => {
        const call = context.recorded("get_order").at(-1);
        if (call === undefined) return [{ path: "total", message: "No order was looked up" }];
        return v.total === call.result.total
          ? []
          : [{ path: "total", message: `The order's total is ${call.result.total}` }];
      },
    },
    {
      id: "total_is_round",
      severity: "flag",
      covers: ["total"],
      run: (v) => (v.total % 100 === 0 ? [] : [{ path: "total", message: "Not round" }]),
    },
    {
      id: "customer_is_short",
      severity: "info",
      covers: ["customer"],
      run: (v) => (v.customer.length <= 5 ? [] : [{ path: "customer", message: "Long name" }]),
    },
  ],
});

/** A ledger whose populations have been promoted, so clean runs can settle without a person. */
class AutoLedger extends MemoryLedger {
  override async rungOf(): Promise<Rung> {
    return "auto";
  }
}

function setup(ledger: MemoryLedger = new MemoryLedger(), limit?: number) {
  let runs = 0;
  let ticks = 0;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    ...(limit === undefined ? {} : { blockedSubmitLimit: { toy_order: limit } }),
  });
  return { ledger, loop };
}

/** Starts a run and looks up its order, so offers can cite `get_order-1`. */
async function started(ledger?: MemoryLedger, limit?: number, orderId = "order-001") {
  const { loop } = setup(ledger, limit);
  await loop.startRun("toy_order", { orderId });
  await loop.lookup("run-001", "get_order", { orderId });
  return loop;
}

async function rejection(promise: Promise<unknown>): Promise<RunErrorCode> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RunError)) throw new Error(`Expected a RunError, got ${String(error)}`);
  return error.code;
}

const of = <T extends StoredEvent["type"]>(events: readonly StoredEvent[], type: T) =>
  events.filter((e): e is Extract<StoredEvent, { type: T }> => e.type === type);

/** An offer of the given order's own values, citing the first lookup. */
const cleanOffer = (orderId = "order-001"): OfferInput => ({
  values: { ...ORDERS[orderId], tags: [] },
  citations: {
    customer: [{ source: "get_order-1", at: "customer" }],
    total: [{ source: "get_order-1", at: "total" }],
  },
});

describe("startRun", () => {
  it("records the run and tells the agent the fields, checks and what nothing checks", async () => {
    const { ledger, loop } = setup();
    const started = await loop.startRun("toy_order", { orderId: "order-001" });
    expect(started).toEqual({
      runId: "run-001",
      contract: { name: "toy_order", version: 2 },
      fields: [
        {
          name: "customer",
          kind: "extracted",
          description: "The customer's name, as the order gives it.",
        },
        { name: "total", kind: "derived" },
        {
          name: "tags",
          kind: "list",
          parts: [{ name: "label", kind: "derived", description: "A short tag." }],
        },
      ],
      checks: [
        { id: "total_matches_order", severity: "blocker", covers: ["total"], gate: true },
        { id: "total_is_round", severity: "flag", covers: ["total"], gate: false },
        { id: "customer_is_short", severity: "info", covers: ["customer"], gate: false },
      ],
      unchecked: ["tags"],
      blockedSubmitLimit: 3,
    });
    expect(await ledger.events("run-001")).toEqual([
      {
        type: "run_started",
        runId: "run-001",
        seq: 1,
        at: "2026-03-01T09:00:00.000Z",
        by: { kind: "agent" },
        contract: { name: "toy_order", version: 2 },
        stillpoint: STILLPOINT_VERSION,
        input: { orderId: "order-001" },
        population: "toy_order@2",
        blockedSubmitLimit: 3,
      },
    ]);
  });

  it("keys the population by client, fulfiller and label, and takes the contract's limit", async () => {
    const ledger = new MemoryLedger();
    const loop = createLoop({
      ledger,
      contracts: [contract],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-001",
      blockedSubmitLimit: { toy_order: 5 },
    });
    const started = await loop.startRun(
      "toy_order",
      { orderId: "order-001" },
      {
        client: { name: "sample-client", version: "1.4.2" },
        label: "nightly",
        fulfiller: { name: "sample-fulfiller", version: 3, configHash: "abc" },
      },
    );
    expect(started.blockedSubmitLimit).toBe(5);
    const [start] = await ledger.runs();
    expect(start?.population).toBe(
      "toy_order@2 client=sample-client@1 fulfiller=sample-fulfiller@3#abc label=nightly",
    );
    expect(start).toMatchObject({
      client: { name: "sample-client", version: "1.4.2" },
      label: "nightly",
      fulfiller: { name: "sample-fulfiller", version: 3, configHash: "abc" },
      blockedSubmitLimit: 5,
    });
  });

  it("refuses an unknown contract and an input its schema rejects, recording nothing", async () => {
    const { ledger, loop } = setup();
    expect(await rejection(loop.startRun("other", { orderId: "order-001" }))).toBe(
      "unknown_contract",
    );
    expect(await rejection(loop.startRun("toy_order", { orderId: "" }))).toBe("invalid_input");
    expect(await rejection(loop.startRun("toy_order", { orderId: 1n }))).toBe("invalid_input");
    expect(await ledger.runs()).toEqual([]);
  });

  it("refuses options that name no contract or set a limit below one", () => {
    const base = { ledger: new MemoryLedger(), now: () => "", newRunId: () => "" };
    expect(() => createLoop({ ...base, contracts: [contract, contract] })).toThrow(/Two contracts/);
    expect(() =>
      createLoop({ ...base, contracts: [contract], blockedSubmitLimit: { other: 3 } }),
    ).toThrow(/names no contract/);
    expect(() =>
      createLoop({ ...base, contracts: [contract], blockedSubmitLimit: { toy_order: 0 } }),
    ).toThrow(/positive integer/);
  });
});

describe("lookup", () => {
  it("records each result whole as a numbered source and returns it", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await loop.lookup("run-001", "get_order", { orderId: "order-001" })).toEqual({
      sourceId: "get_order-1",
      result: ORDERS["order-001"],
    });
    expect(await loop.lookup("run-001", "get_order", { orderId: "order-002" })).toMatchObject({
      sourceId: "get_order-2",
    });
    const [first] = of(await ledger.events("run-001"), "lookup_called");
    expect(first).toEqual({
      type: "lookup_called",
      runId: "run-001",
      seq: 2,
      at: "2026-03-01T09:00:01.000Z",
      by: { kind: "agent" },
      lookup: "get_order",
      args: { orderId: "order-001" },
      result: {
        ok: true,
        sourceId: "get_order-1",
        content: ORDERS["order-001"],
        contentHash: hashJson(ORDERS["order-001"]),
      },
    });
  });

  it("records a call that throws or breaks its schema as a failure, never a source", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await rejection(loop.lookup("run-001", "get_order", { orderId: "order-404" }))).toBe(
      "lookup_failed",
    );
    expect(await rejection(loop.lookup("run-001", "get_broken", {}))).toBe("lookup_failed");
    const calls = of(await ledger.events("run-001"), "lookup_called");
    expect(calls.map((c) => c.result)).toEqual([
      { ok: false, error: "No order order-404" },
      { ok: false, error: expect.stringContaining("doesn't match its schema") },
    ]);
    // The failed call took no number, and citing a failed call blocks like any unknown source.
    expect(await loop.lookup("run-001", "get_order", { orderId: "order-001" })).toMatchObject({
      sourceId: "get_order-1",
    });
  });

  it("refuses unknown lookups and bad arguments without recording a call", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await rejection(loop.lookup("run-001", "get_other", {}))).toBe("unknown_lookup");
    expect(await rejection(loop.lookup("run-001", "get_order", { orderId: "" }))).toBe(
      "invalid_args",
    );
    expect(await rejection(loop.lookup("run-404", "get_order", {}))).toBe("unknown_run");
    expect(of(await ledger.events("run-001"), "lookup_called")).toEqual([]);
  });

  it("skips a source id the agent already supplied text under", async () => {
    const { loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.offer("run-001", { values: {}, supplied: [{ id: "get_order-1", text: "a note" }] });
    expect(await loop.lookup("run-001", "get_order", { orderId: "order-001" })).toMatchObject({
      sourceId: "get_order-2",
    });
  });
});

describe("offer", () => {
  it("validates the draft against the run's lookups and records it", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    expect(await loop.offer("run-001", cleanOffer())).toEqual({
      offerSeq: 3,
      outcome: "valid",
      complete: true,
      findings: [
        {
          checkId: "customer_is_short",
          checkKind: "contract",
          severity: "info",
          path: ["customer"],
          message: "Long name",
        },
      ],
      missing: [],
    });
    const [made] = of(await ledger.events("run-001"), "offer_made");
    expect(made).toMatchObject({
      by: { kind: "agent" },
      sent: { values: cleanOffer().values, citations: cleanOffer().citations },
      supplied: [],
      draft: { values: cleanOffer().values, citations: cleanOffer().citations },
      validation: { outcome: "valid", missing: [] },
    });
  });

  it("adds offers up field by field, dropping the citations of a replaced value", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    const first = await loop.offer("run-001", {
      values: { customer: "Customer 1" },
      citations: { customer: [{ source: "get_order-1", at: "customer" }] },
    });
    expect(first).toMatchObject({ outcome: "incomplete", complete: false });
    expect(first.missing).toEqual(["total", "tags"]);
    const second = await loop.offer("run-001", { values: { total: 3000, tags: [] } });
    expect(second.missing).toEqual([]);
    // The total lost no citation it had, but has none of its own, so it's flagged.
    expect(second.findings.map((f) => f.checkId)).toEqual([
      "derived_has_citation",
      "customer_is_short",
    ]);
    await loop.offer("run-001", { values: { customer: "Customer 1" } });
    const offers = of(await ledger.events("run-001"), "offer_made");
    expect(offers.at(-1)?.draft.citations).toEqual({});
  });

  it("keeps supplied text as a source later offers can cite", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    await loop.offer("run-001", {
      values: {},
      supplied: [{ id: "note", text: "Customer 1 asked for this." }],
    });
    const result = await loop.offer("run-001", {
      ...cleanOffer(),
      citations: { ...cleanOffer().citations, customer: [{ source: "note" }] },
    });
    expect(result.findings.map((f) => f.checkId)).toEqual([
      // The note is cited whole, not at a field holding the name, so the copy can't be checked.
      "extracted_matches_source",
      "customer_is_short",
    ]);
    expect(result.findings.some((f) => f.checkId === "cites_recorded_source")).toBe(false);
    const [made] = of(await ledger.events("run-001"), "offer_made");
    expect(made?.supplied).toEqual([
      {
        sourceId: "note",
        content: "Customer 1 asked for this.",
        contentHash: hashJson("Customer 1 asked for this."),
      },
    ]);
  });

  it("blocks a citation to a source the run never recorded", async () => {
    const { loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    const result = await loop.offer("run-001", cleanOffer());
    expect(result.outcome).toBe("invalid");
    expect(result.findings.filter((f) => f.checkId === "cites_recorded_source")).toHaveLength(2);
  });

  it("refuses a supplied id that collides with a source or repeats, recording nothing", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    await loop.offer("run-001", { values: {}, supplied: [{ id: "note", text: "a" }] });
    const supply = (...ids: string[]) =>
      loop.offer("run-001", { values: {}, supplied: ids.map((id) => ({ id, text: "b" })) });
    expect(await rejection(supply("get_order-1"))).toBe("invalid_offer");
    expect(await rejection(supply("note"))).toBe("invalid_offer");
    expect(await rejection(supply("fresh", "fresh"))).toBe("invalid_offer");
    expect(await rejection(loop.offer("run-001", { values: 3 } as never))).toBe("invalid_offer");
    expect(of(await ledger.events("run-001"), "offer_made")).toHaveLength(1);
  });
});

const finding = (checkId: string, severity: string) =>
  expect.objectContaining({ checkId, severity });

describe("submit", () => {
  it("sends a clean run to a person at assist, and the run takes no more work", async () => {
    const loop = await started();
    await loop.offer("run-001", cleanOffer());
    expect(await loop.submit("run-001", "complete")).toEqual({
      result: "review",
      reasons: [{ kind: "assist" }],
      blockedSubmits: 0,
      blockedSubmitLimit: 3,
    });
    expect(await loop.getRun("run-001")).toEqual({
      runId: "run-001",
      contract: { name: "toy_order", version: 2 },
      population: "toy_order@2",
      status: "review",
      reasons: [{ kind: "assist" }],
    });
    expect(await rejection(loop.offer("run-001", cleanOffer()))).toBe("run_closed");
    expect(await rejection(loop.lookup("run-001", "get_order", { orderId: "order-001" }))).toBe(
      "run_closed",
    );
    expect(await rejection(loop.submit("run-001", "complete"))).toBe("run_closed");
  });

  it("settles a clean run at auto, info findings and all", async () => {
    const ledger = new AutoLedger();
    const loop = await started(ledger);
    await loop.offer("run-001", cleanOffer());
    const values = cleanOffer().values;
    expect(await loop.submit("run-001", "complete")).toEqual({
      result: "settled",
      reasons: [],
      blockedSubmits: 0,
      blockedSubmitLimit: 3,
      values,
    });
    const events = await ledger.events("run-001");
    expect(of(events, "submitted")).toMatchObject([{ seq: 4, offerSeq: 3, result: "settled" }]);
    expect(of(events, "settled")).toMatchObject([
      { offerSeq: 3, values, via: { type: "submitted", seq: 4 }, by: { kind: "agent" } },
    ]);
    expect(await loop.getRun("run-001")).toMatchObject({ status: "settled", reasons: [], values });
    expect(await rejection(loop.submit("run-001", "complete"))).toBe("run_closed");
  });

  it("blocks on each blocker and on a gap, and keeps the run open", async () => {
    const loop = await started(new AutoLedger());
    await loop.offer("run-001", {
      values: { customer: "Customer 1", total: 1 },
      citations: { customer: [{ source: "get_order-9" }], total: [{ source: "get_order-8" }] },
    });
    const blocked = await loop.submit("run-001", "complete");
    expect(blocked).toMatchObject({ result: "blocked", blockedSubmits: 1 });
    expect(blocked.reasons).toEqual([
      { kind: "blocker", finding: finding("cites_recorded_source", "blocker") },
      { kind: "blocker", finding: finding("cites_recorded_source", "blocker") },
      { kind: "missing", fields: ["tags"] },
    ]);
    expect(await loop.getRun("run-001")).toMatchObject({
      status: "open",
      reasons: blocked.reasons,
    });

    await loop.offer("run-001", { ...cleanOffer(), values: { total: 1, tags: [] } });
    expect(await loop.submit("run-001", "as_is")).toMatchObject({
      result: "blocked",
      reasons: [{ kind: "blocker", finding: finding("total_matches_order", "blocker") }],
      blockedSubmits: 2,
    });

    await loop.offer("run-001", { values: { total: 3000 } });
    // The total lost its citation, so the clean total now draws a flag rather than a blocker.
    expect(await loop.submit("run-001", "complete")).toMatchObject({
      result: "review",
      reasons: [{ kind: "flag", finding: finding("derived_has_citation", "flag") }],
      blockedSubmits: 2,
    });
  });

  it("blocks a gap submitted complete, and sends it to a person submitted as is", async () => {
    const offer = { values: { customer: "Customer 1" }, citations: cleanOffer().citations };
    const loop = await started(new AutoLedger());
    await loop.offer("run-001", offer);
    expect(await loop.submit("run-001", "complete")).toMatchObject({
      result: "blocked",
      reasons: [{ kind: "missing", fields: ["total", "tags"] }],
    });
    expect(await loop.submit("run-001", "as_is")).toMatchObject({
      result: "review",
      reasons: [{ kind: "missing", fields: ["total", "tags"] }, { kind: "as_is" }],
    });
  });

  it("gives every flag its own reason, beside as is and assist", async () => {
    const loop = await started(undefined, undefined, "order-002");
    await loop.offer("run-001", {
      values: { customer: "Customer 2", total: 3050, tags: [] },
      citations: { customer: [{ source: "get_order-1", at: "customer" }] },
    });
    expect((await loop.submit("run-001", "as_is")).reasons).toEqual([
      { kind: "flag", finding: finding("derived_has_citation", "flag") },
      { kind: "flag", finding: finding("total_is_round", "flag") },
      { kind: "as_is" },
      { kind: "assist" },
    ]);
  });

  it("judges the empty draft when nothing was offered", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await loop.submit("run-001", "complete")).toMatchObject({
      result: "blocked",
      reasons: [{ kind: "missing", fields: ["customer", "total", "tags"] }],
    });
    expect(await loop.submit("run-001", "as_is")).toMatchObject({
      result: "review",
      reasons: [
        { kind: "missing", fields: ["customer", "total", "tags"] },
        { kind: "as_is" },
        { kind: "assist" },
      ],
    });
    const submits = of(await ledger.events("run-001"), "submitted");
    expect(submits.map((s) => s.offerSeq)).toEqual([undefined, undefined]);
  });

  it("refuses a mode it doesn't know and a run that never started", async () => {
    const { loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await rejection(loop.submit("run-001", "later" as never))).toBe("invalid_mode");
    expect(await rejection(loop.submit("run-404", "complete"))).toBe("unknown_run");
    expect(await rejection(loop.getRun("run-404"))).toBe("unknown_run");
    expect(await loop.getRun("run-001")).toMatchObject({ status: "open", reasons: [] });
  });
});

describe("exhaustion", () => {
  const blocker = { kind: "blocker", finding: finding("total_matches_order", "blocker") };
  const wrongTotal = { ...cleanOffer(), values: { ...cleanOffer().values, total: 1 } };

  it("sends the run to a person on the blocked submit that reaches the limit", async () => {
    const ledger = new AutoLedger();
    const loop = await started(ledger);
    for (const count of [1, 2]) {
      // Offers between submits don't count toward the limit; only blocked submits do.
      await loop.offer("run-001", wrongTotal);
      await loop.offer("run-001", wrongTotal);
      expect(await loop.submit("run-001", "complete")).toEqual({
        result: "blocked",
        reasons: [blocker],
        blockedSubmits: count,
        blockedSubmitLimit: 3,
      });
    }
    expect(await loop.submit("run-001", "as_is")).toEqual({
      result: "review",
      reasons: [blocker, { kind: "exhausted", blockedSubmits: 3, limit: 3 }],
      blockedSubmits: 3,
      blockedSubmitLimit: 3,
    });
    expect(await loop.getRun("run-001")).toMatchObject({
      status: "review",
      reasons: [blocker, { kind: "exhausted", blockedSubmits: 3, limit: 3 }],
    });
    expect(await rejection(loop.submit("run-001", "complete"))).toBe("run_closed");
    expect(await rejection(loop.offer("run-001", cleanOffer()))).toBe("run_closed");
    const submits = of(await ledger.events("run-001"), "submitted");
    expect(submits.map((s) => s.result)).toEqual(["blocked", "blocked", "review"]);
  });

  it("takes each contract's own limit", async () => {
    const loop = await started(undefined, 1);
    await loop.offer("run-001", wrongTotal);
    expect(await loop.submit("run-001", "complete")).toMatchObject({
      result: "review",
      reasons: [blocker, { kind: "exhausted", blockedSubmits: 1, limit: 1 }],
      blockedSubmits: 1,
      blockedSubmitLimit: 1,
    });
  });

  it("counts a gap submitted complete as blocked", async () => {
    const loop = await started(undefined, 2);
    expect(await loop.submit("run-001", "complete")).toMatchObject({ result: "blocked" });
    expect((await loop.submit("run-001", "complete")).reasons).toEqual([
      { kind: "missing", fields: ["customer", "total", "tags"] },
      { kind: "exhausted", blockedSubmits: 2, limit: 2 },
    ]);
  });
});

describe("the loop's record", () => {
  it("is the same for the same calls", async () => {
    const play = async () => {
      const { ledger, loop } = setup();
      await loop.startRun("toy_order", { orderId: "order-001" });
      await loop.lookup("run-001", "get_order", { orderId: "order-001" });
      await loop.offer("run-001", cleanOffer());
      return ledger.events("run-001");
    };
    expect(await play()).toEqual(await play());
  });

  it("takes one run's calls one at a time, in the order they were made", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await Promise.all([
      loop.lookup("run-001", "get_order", { orderId: "order-001" }),
      loop.lookup("run-001", "get_order", { orderId: "order-002" }),
      loop.offer("run-001", cleanOffer()),
    ]);
    const events = await ledger.events("run-001");
    const calls = of(events, "lookup_called").map((c) => (c.result.ok ? c.result.sourceId : ""));
    expect(calls).toEqual(["get_order-1", "get_order-2"]);
    // The offer was judged after both lookups, against the later order's total.
    expect(of(events, "offer_made")[0]?.validation.findings).toMatchObject([
      { checkId: "total_matches_order", message: "The order's total is 3050" },
    ]);
  });
});
