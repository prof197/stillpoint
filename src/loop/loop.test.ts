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
import { agentViewHash } from "../schema/index.ts";
import { type OfferInput, RunError, type RunErrorCode } from "./api.ts";
import { createLoop } from "./loop.ts";
import { explainReason } from "./reasons.ts";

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

const POPULATION = "toy_order@2";
const DECISION_CASE = { runs: 30, corrections: 0 };

/** A person's decision on the population's rung, recorded as the ledger takes it. */
async function decide(
  ledger: MemoryLedger,
  action: "promote" | "keep" | "demote",
  population = POPULATION,
): Promise<void> {
  const from = await ledger.rungOf(population);
  const to: Rung = action === "keep" ? from : action === "promote" ? "auto" : "assist";
  await ledger.decide({
    type: "decided",
    population,
    at: "2026-03-01T08:00:00Z",
    by: { kind: "person", name: "reviewer-one" },
    action,
    from,
    to,
    reason: "The synthetic case says so.",
    case: { hash: hashJson(DECISION_CASE), content: DECISION_CASE },
  });
}

/** A ledger whose population a person promoted, so clean runs can settle without a person. */
async function autoLedger(): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  await decide(ledger, "promote");
  return ledger;
}

function setup(ledger: MemoryLedger = new MemoryLedger(), limit?: number, spotCheckEvery?: number) {
  let runs = 0;
  let ticks = 0;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    ...(limit === undefined ? {} : { blockedSubmitLimit: { toy_order: limit } }),
    ...(spotCheckEvery === undefined ? {} : { spotCheckEvery: { toy_order: spotCheckEvery } }),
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
  it("reads the clock and draws a random run id when none is given", async () => {
    const ledger = new MemoryLedger();
    const loop = createLoop({ ledger, contracts: [contract] });
    const before = Date.now();
    const { runId } = await loop.startRun("toy_order", { orderId: "order-001" });
    expect(runId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const [started] = await ledger.events(runId);
    expect(Date.parse(started?.at ?? "")).toBeGreaterThanOrEqual(before - 1000);
  });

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
      judged: [],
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
        idleLimitHours: 24,
        agentView: agentViewHash(contract),
        spotCheckEvery: 20,
      },
    ]);
  });

  it("keys the population by client, fulfiller and label, and takes the contract's limits", async () => {
    const ledger = new MemoryLedger();
    const loop = createLoop({
      ledger,
      contracts: [contract],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-001",
      blockedSubmitLimit: { toy_order: 5 },
      idleLimitHours: { toy_order: 0.5 },
      spotCheckEvery: { toy_order: 10 },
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
      idleLimitHours: 0.5,
      spotCheckEvery: 10,
    });
  });

  it("refuses a label that would end its key as a replay population's does", async () => {
    const { ledger, loop } = setup();
    await expect(
      loop.startRun("toy_order", { orderId: "order-001" }, { label: "nightly replay" }),
    ).rejects.toThrow(/marks a replay's population/);
    await loop.startRun("toy_order", { orderId: "order-001" }, { label: "replay" });
    expect((await ledger.runs()).map((run) => run.population)).toEqual([
      "toy_order@2 label=replay",
    ]);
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
    expect(() =>
      createLoop({ ...base, contracts: [contract], spotCheckEvery: { other: 20 } }),
    ).toThrow(/names no contract/);
    expect(() =>
      createLoop({ ...base, contracts: [contract], spotCheckEvery: { toy_order: 1.5 } }),
    ).toThrow(/positive integer/);
    expect(() =>
      createLoop({ ...base, contracts: [contract], idleLimitHours: { other: 24 } }),
    ).toThrow(/idle limit names no contract/);
    for (const hours of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createLoop({ ...base, contracts: [contract], idleLimitHours: { toy_order: hours } }),
      ).toThrow(/positive number of hours/);
    }
  });

  it("refuses a contract with a judgment unless it has a source to answer it", () => {
    const base = { ledger: new MemoryLedger(), now: () => "", newRunId: () => "" };
    const judged = defineContract({
      ...contract,
      judgment: {
        model: { provider: "anthropic", id: "model-a" },
        questions: {
          tagsFit: { ask: "Do the tags fit the order?", covers: ["tags"], answer: z.boolean() },
        },
        judge: () => [],
      },
    });
    expect(() => createLoop({ ...base, contracts: [judged] })).toThrow(/needs a judgment source/);
    const unanswered = async () => ({ ok: false, error: "No model here", costUsd: 0 }) as const;
    expect(() => createLoop({ ...base, contracts: [judged], judgment: unanswered })).not.toThrow();
  });
});

describe("startRun with a swap fulfiller", () => {
  const plain = { name: "plain", version: 1, configHash: "cfg-1" };
  const population = "toy_order@2 fulfiller=plain@1#cfg-1";
  const qualified = (reproduced: number) => ({
    type: "qualified" as const,
    population,
    at: "2026-02-01T09:00:00Z",
    by: { kind: "automated" as const, name: "replay" },
    contract: { name: "toy_order", version: 2 },
    fulfiller: plain,
    cases: { count: 2, hash: hashJson(["run-900.4", "run-901.4"]) },
    reproduced,
    misses: reproduced === 2 ? [] : [{ runId: "run-901", reviewSeq: 4, fields: ["total"] }],
  });

  it("refuses the run until the fulfiller's latest replay reproduced every case", async () => {
    const { ledger, loop } = setup();
    const start = () =>
      loop.startRun("toy_order", { orderId: "order-001" }, { fulfiller: { ...plain, swap: true } });
    expect(await rejection(start())).toBe("unqualified");
    await ledger.qualify(qualified(1));
    await expect(start()).rejects.toThrow(/reproduced 1 of 2 generated evals/);
    expect(await ledger.runs()).toEqual([]);

    await ledger.qualify(qualified(2));
    const { runId } = await start();
    const [first] = await ledger.events(runId);
    expect(first).toMatchObject({ population, fulfiller: plain });
    expect(first).not.toHaveProperty("fulfiller.swap");
    expect(await ledger.rungOf(population)).toBe("assist");
  });

  it("starts a fulfiller that isn't a swap without asking", async () => {
    const { loop } = setup();
    await expect(
      loop.startRun("toy_order", { orderId: "order-001" }, { fulfiller: plain }),
    ).resolves.toMatchObject({ runId: "run-001" });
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

  it("records a call with bad arguments with its error, but not one to no lookup or run", async () => {
    const { ledger, loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    expect(await rejection(loop.lookup("run-001", "get_other", {}))).toBe("unknown_lookup");
    expect(await rejection(loop.lookup("run-404", "get_order", {}))).toBe("unknown_run");
    const bad = await loop.lookup("run-001", "get_order", { orderId: "" }).catch((e) => e);
    expect(bad).toMatchObject({ code: "invalid_args" });
    expect(await rejection(loop.lookup("run-001", "get_order", () => 1))).toBe("invalid_args");

    expect(of(await ledger.events("run-001"), "lookup_called")).toMatchObject([
      { lookup: "get_order", args: { orderId: "" }, result: { ok: false, error: bad.message } },
      {
        lookup: "get_order",
        args: null,
        result: { ok: false, error: "The arguments must be JSON" },
      },
    ]);
    // Neither is a source, so the first good call still takes the first id.
    expect(await loop.lookup("run-001", "get_order", { orderId: "order-001" })).toMatchObject({
      sourceId: "get_order-1",
    });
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

  it("refuses a supplied id that collides with a source or repeats, recording the refusal", async () => {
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
    expect(await rejection(loop.offer("run-001", { values: {}, extra: () => 1 } as never))).toBe(
      "invalid_offer",
    );
    const events = await ledger.events("run-001");
    expect(of(events, "offer_made")).toHaveLength(1);
    expect(of(events, "offer_refused").map(({ sent, error }) => ({ sent, error }))).toEqual([
      {
        sent: { values: {}, supplied: [{ id: "get_order-1", text: "b" }] },
        error: 'Source id "get_order-1" is taken; supply the text under a new id',
      },
      {
        sent: { values: {}, supplied: [{ id: "note", text: "b" }] },
        error: 'Source id "note" is taken; supply the text under a new id',
      },
      {
        sent: {
          values: {},
          supplied: [
            { id: "fresh", text: "b" },
            { id: "fresh", text: "b" },
          ],
        },
        error: 'Source id "fresh" is taken; supply the text under a new id',
      },
      { sent: { values: 3 }, error: expect.stringContaining("values") },
      { sent: null, error: expect.stringContaining("extra") },
    ]);
    // A refusal makes no draft, so the next offer is judged against the one before it.
    expect((await loop.getRun("run-001")).status).toBe("open");
  });
});

const finding = (checkId: string, severity: string) =>
  expect.objectContaining({ checkId, severity });

/** A reason as the agent gets it; reasons.test.ts holds each sentence to its wording. */
const said = <T extends object>(reason: T) => ({ ...reason, message: expect.any(String) });

describe("submit", () => {
  it("sends a clean run to a person at assist, and the run takes no more work", async () => {
    const ledger = new MemoryLedger();
    const loop = await started(ledger);
    await loop.offer("run-001", cleanOffer());
    const assist = {
      kind: "assist",
      message:
        "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix.",
    };
    expect(await loop.submit("run-001", "complete")).toEqual({
      result: "review",
      reasons: [assist],
      blockedSubmits: 0,
      blockedSubmitLimit: 3,
    });
    expect(await loop.getRun("run-001")).toEqual({
      runId: "run-001",
      contract: { name: "toy_order", version: 2 },
      population: "toy_order@2",
      status: "review",
      reasons: [assist],
    });
    // The sentence is for the agent; the ledger keeps the reason alone.
    expect(of(await ledger.events("run-001"), "submitted")).toMatchObject([
      { reasons: [{ kind: "assist" }] },
    ]);
    expect(of(await ledger.events("run-001"), "submitted")[0]?.reasons[0]).not.toHaveProperty(
      "message",
    );
    expect(await rejection(loop.offer("run-001", cleanOffer()))).toBe("run_closed");
    expect(await rejection(loop.lookup("run-001", "get_order", { orderId: "order-001" }))).toBe(
      "run_closed",
    );
    expect(await rejection(loop.submit("run-001", "complete"))).toBe("run_closed");
  });

  it("settles a clean run at auto, info findings and all", async () => {
    const ledger = await autoLedger();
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
    const loop = await started(await autoLedger());
    await loop.offer("run-001", {
      values: { customer: "Customer 1", total: 1 },
      citations: { customer: [{ source: "get_order-9" }], total: [{ source: "get_order-8" }] },
    });
    const blocked = await loop.submit("run-001", "complete");
    expect(blocked).toMatchObject({ result: "blocked", blockedSubmits: 1 });
    expect(blocked.reasons).toEqual([
      said({ kind: "blocker", finding: finding("cites_recorded_source", "blocker") }),
      said({ kind: "blocker", finding: finding("cites_recorded_source", "blocker") }),
      said({ kind: "missing", fields: ["tags"] }),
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
    const loop = await started(await autoLedger());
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
      said({ kind: "flag", finding: finding("derived_has_citation", "flag") }),
      said({ kind: "flag", finding: finding("total_is_round", "flag") }),
      said({ kind: "as_is" }),
      said({ kind: "assist" }),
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
  const blocker = said({ kind: "blocker", finding: finding("total_matches_order", "blocker") });
  const wrongTotal = { ...cleanOffer(), values: { ...cleanOffer().values, total: 1 } };

  it("sends the run to a person on the blocked submit that reaches the limit", async () => {
    const ledger = await autoLedger();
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
      reasons: [blocker, said({ kind: "exhausted", blockedSubmits: 3, limit: 3 })],
      blockedSubmits: 3,
      blockedSubmitLimit: 3,
    });
    expect(await loop.getRun("run-001")).toMatchObject({
      status: "review",
      reasons: [blocker, said({ kind: "exhausted", blockedSubmits: 3, limit: 3 })],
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
      said({ kind: "missing", fields: ["customer", "total", "tags"] }),
      said({ kind: "exhausted", blockedSubmits: 2, limit: 2 }),
    ]);
  });
});

/** A run in review on its clean offer (seq 3), or on a flagged one for order-002. */
async function inReview(orderId = "order-001", ledger = new MemoryLedger()) {
  const loop = await started(ledger, undefined, orderId);
  await loop.offer("run-001", cleanOffer(orderId));
  await loop.submit("run-001", "complete");
  return { loop, ledger };
}

/** A run suspended for exhaustion with a wrong total, its last offer seq 5. */
async function exhausted() {
  const ledger = new MemoryLedger();
  const loop = await started(ledger, 2);
  await loop.offer("run-001", { ...cleanOffer(), values: { ...cleanOffer().values, total: 1 } });
  await loop.submit("run-001", "complete");
  await loop.offer("run-001", { ...cleanOffer(), values: { ...cleanOffer().values, total: 2 } });
  await loop.submit("run-001", "complete");
  return { loop, ledger };
}

const roundFlag = { checkId: "total_is_round", path: ["total"] };

describe("waiting and show", () => {
  it("lists the runs waiting for a person, oldest first, by population when asked", async () => {
    const { loop } = setup();
    for (const label of ["a", "b", "a", "a"]) {
      await loop.startRun("toy_order", { orderId: "order-001" }, { label });
    }
    await loop.submit("run-003", "as_is");
    await loop.submit("run-001", "as_is");
    await loop.submit("run-002", "as_is");
    await loop.reject("run-002", { by: "Reviewer One", reason: "Duplicate" });
    const ids = (views: readonly { runId: string }[]) => views.map((v) => v.runId);
    expect(ids(await loop.waiting())).toEqual(["run-001", "run-003"]);
    expect(ids(await loop.waiting({ population: "toy_order@2 label=a" }))).toEqual([
      "run-001",
      "run-003",
    ]);
    expect(ids(await loop.waiting({ population: "toy_order@2 label=b" }))).toEqual([]);
  });

  it("shows a run's view, latest draft and whole history", async () => {
    const { loop, ledger } = await inReview();
    expect(await loop.show("run-001")).toEqual({
      view: await loop.getRun("run-001"),
      draft: { values: cleanOffer().values, citations: cleanOffer().citations },
      offerSeq: 3,
      history: await ledger.events("run-001"),
    });
    const { loop: fresh } = setup();
    await fresh.startRun("toy_order", { orderId: "order-001" });
    expect(await fresh.show("run-001")).toMatchObject({ draft: undefined, offerSeq: undefined });
    expect(await rejection(fresh.show("run-404"))).toBe("unknown_run");
  });
});

describe("approve", () => {
  it("settles the offer the person saw, through their review", async () => {
    const { loop, ledger } = await inReview();
    expect(await loop.approve("run-001", { by: "Reviewer One", offerSeq: 3 })).toEqual({
      status: "settled",
      values: cleanOffer().values,
      blockers: [],
      missing: [],
    });
    const events = await ledger.events("run-001");
    const person = { kind: "person", name: "Reviewer One" };
    expect(of(events, "reviewed")).toMatchObject([
      { seq: 5, by: person, action: "approve", offerSeq: 3, verdicts: [], changes: [] },
    ]);
    expect(of(events, "settled")).toMatchObject([
      { by: person, offerSeq: 3, values: cleanOffer().values, via: { type: "reviewed", seq: 5 } },
    ]);
    expect(await loop.getRun("run-001")).toMatchObject({
      status: "settled",
      reasons: [{ kind: "assist" }],
      values: cleanOffer().values,
    });
    expect(await rejection(loop.approve("run-001", { by: "Reviewer One", offerSeq: 3 }))).toBe(
      "not_in_review",
    );
  });

  it("records an automated reviewer as automated, never as a person", async () => {
    const { loop, ledger } = await inReview();
    const automated = { kind: "automated", name: "known-values" } as const;
    expect(await loop.approve("run-001", { by: automated, offerSeq: 3 })).toMatchObject({
      status: "settled",
    });
    const events = await ledger.events("run-001");
    expect(of(events, "reviewed")).toMatchObject([{ by: automated, action: "approve" }]);
    expect(of(events, "settled")).toMatchObject([{ by: automated }]);
    const [labeled] = await ledger.cases();
    expect(labeled?.reviewer).toEqual(automated);
  });

  it("records the fields a reviewer didn't judge, on an approval and on a correction", async () => {
    const automated = { kind: "automated", name: "known-values" } as const;
    const approved = await inReview();
    await approved.loop.approve("run-001", { by: automated, offerSeq: 3, unjudged: ["tags"] });
    expect(of(await approved.ledger.events("run-001"), "reviewed")).toMatchObject([
      { action: "approve", unjudged: ["tags"] },
    ]);
    const corrected = await inReview();
    await corrected.loop.correct("run-001", {
      by: automated,
      values: { tags: [] },
      unjudged: ["total"],
    });
    expect(of(await corrected.ledger.events("run-001"), "reviewed")).toMatchObject([
      { action: "correct", unjudged: ["total"] },
    ]);
  });

  it("refuses a review by the agent, which can't label its own work", async () => {
    const { loop } = await inReview();
    const asAgent = { by: { kind: "agent" }, reason: "x" } as never;
    expect(await rejection(loop.reject("run-001", asAgent))).toBe("invalid_review");
  });

  it("records a verdict on each flag the person cleared, and only on flags they saw", async () => {
    const { loop, ledger } = await inReview("order-002");
    const approve = (verdicts: { checkId: string; path: string[]; verdict: string }[]) =>
      loop.approve("run-001", { by: "Reviewer One", offerSeq: 3, verdicts } as never);
    expect(await rejection(approve([{ ...roundFlag, path: ["customer"], verdict: "wrong" }]))).toBe(
      "invalid_review",
    );
    expect(
      await rejection(
        approve([
          { ...roundFlag, verdict: "wrong" },
          { ...roundFlag, verdict: "right" },
        ]),
      ),
    ).toBe("invalid_review");
    expect(await approve([{ ...roundFlag, verdict: "wrong" }])).toMatchObject({
      status: "settled",
    });
    expect(of(await ledger.events("run-001"), "reviewed")[0]?.verdicts).toEqual([
      { ...roundFlag, verdict: "wrong" },
    ]);
  });

  it("refuses an approval of any offer but the latest", async () => {
    const loop = await started();
    await loop.offer("run-001", cleanOffer());
    await loop.offer("run-001", cleanOffer());
    await loop.submit("run-001", "complete");
    expect(await rejection(loop.approve("run-001", { by: "Reviewer One", offerSeq: 3 }))).toBe(
      "stale_approval",
    );
    expect(await loop.approve("run-001", { by: "Reviewer One", offerSeq: 4 })).toMatchObject({
      status: "settled",
    });
  });

  it("refuses an approval after a correction made a newer offer", async () => {
    const { loop } = await exhausted();
    const kept = await loop.correct("run-001", { by: "Reviewer One", values: { tags: [] } });
    expect(kept.status).toBe("review");
    expect(await rejection(loop.approve("run-001", { by: "Reviewer Two", offerSeq: 5 }))).toBe(
      "stale_approval",
    );
  });

  it("can't settle a draft with a blocker or a gap", async () => {
    const { loop } = await exhausted();
    expect(await rejection(loop.approve("run-001", { by: "Reviewer One", offerSeq: 5 }))).toBe(
      "blocked_draft",
    );
    const { loop: gappy } = setup();
    await gappy.startRun("toy_order", { orderId: "order-001" });
    await gappy.offer("run-001", { values: { tags: [] } });
    await gappy.submit("run-001", "as_is");
    expect(await rejection(gappy.approve("run-001", { by: "Reviewer One", offerSeq: 2 }))).toBe(
      "blocked_draft",
    );
    expect(await rejection(gappy.approve("run-001", { by: "" } as never))).toBe("invalid_review");
  });

  it("only acts on a run waiting for review", async () => {
    const loop = await started();
    await loop.offer("run-001", cleanOffer());
    const approval = { by: "Reviewer One", offerSeq: 3 };
    expect(await rejection(loop.approve("run-001", approval))).toBe("not_in_review");
    expect(await rejection(loop.approve("run-404", approval))).toBe("unknown_run");
  });
});

describe("correct", () => {
  it("stores the person's values as their offer, records each change, and settles", async () => {
    const { loop, ledger } = await inReview("order-002");
    const result = await loop.correct("run-001", {
      by: "Reviewer One",
      values: { total: 3100 },
      citations: { total: [{ source: "get_order-1", at: "total" }] },
      notes: { total: "Rounded up, as agreed by phone." },
      verdicts: [{ ...roundFlag, verdict: "right" }],
    });
    // The corrected total no longer matches the order; the gate's blocker stands.
    expect(result).toMatchObject({
      status: "review",
      blockers: [finding("total_matches_order", "blocker")],
      missing: [],
    });
    const events = await ledger.events("run-001");
    const person = { kind: "person", name: "Reviewer One" };
    expect(of(events, "offer_made").at(-1)).toMatchObject({
      seq: 5,
      by: person,
      sent: { values: { total: 3100 } },
      supplied: [],
      draft: { values: { customer: "Customer 2", total: 3100, tags: [] } },
    });
    expect(of(events, "reviewed")).toMatchObject([
      {
        by: person,
        action: "correct",
        offerSeq: 5,
        verdicts: [{ ...roundFlag, verdict: "right" }],
        changes: [
          { field: "total", before: 3050, after: 3100, note: "Rounded up, as agreed by phone." },
        ],
      },
    ]);
    expect(of(events, "reviewed")[0]).not.toHaveProperty("override");
    expect(of(events, "settled")).toEqual([]);
    expect(await loop.getRun("run-001")).toMatchObject({ status: "review" });

    expect(
      await loop.correct("run-001", {
        by: "Reviewer One",
        values: { total: 3050 },
        citations: { total: [{ source: "get_order-1", at: "total" }] },
      }),
    ).toEqual({
      status: "settled",
      values: { customer: "Customer 2", total: 3050, tags: [] },
      blockers: [],
      missing: [],
    });
    expect(of(await ledger.events("run-001"), "settled")).toMatchObject([
      { by: person, offerSeq: 7, via: { type: "reviewed", seq: 8 } },
    ]);
  });

  it("settles over a standing blocker with an override, and records it", async () => {
    const { loop, ledger } = await exhausted();
    const result = await loop.correct("run-001", {
      by: "Reviewer One",
      values: { total: 2999 },
      override: { reason: "The order system's total is out of date." },
    });
    expect(result).toMatchObject({
      status: "settled",
      values: { total: 2999 },
      blockers: [finding("total_matches_order", "blocker")],
      missing: [],
    });
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed).toMatchObject({
      changes: [{ field: "total", before: 2, after: 2999 }],
      override: { reason: "The order system's total is out of date." },
    });
  });

  it("records no override when nothing stood to override", async () => {
    const { loop, ledger } = await exhausted();
    const result = await loop.correct("run-001", {
      by: "Reviewer One",
      values: { total: 3000 },
      citations: { total: [{ source: "get_order-1", at: "total" }] },
      override: { reason: "Just in case." },
    });
    expect(result).toEqual({
      status: "settled",
      values: cleanOffer().values,
      blockers: [],
      missing: [],
    });
    expect(of(await ledger.events("run-001"), "reviewed")[0]).not.toHaveProperty("override");
  });

  it("holds a person's extracted value to its source like the agent's", async () => {
    const { loop } = await inReview();
    const result = await loop.correct("run-001", {
      by: "Reviewer One",
      values: { customer: "Customer One" },
    });
    expect(result).toMatchObject({
      status: "review",
      blockers: [finding("extracted_matches_source", "blocker")],
      missing: [],
    });
  });

  it("settles a gap the person fills, and refuses notes and verdicts it can't place", async () => {
    const { loop } = setup();
    await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    await loop.offer("run-001", {
      values: { customer: "Customer 1" },
      citations: { customer: [{ source: "get_order-1", at: "customer" }] },
    });
    expect(await loop.submit("run-001", "as_is")).toMatchObject({ result: "review" });
    expect(
      await loop.correct("run-001", {
        by: "Reviewer One",
        values: { tags: [] },
      }),
    ).toEqual({ status: "review", blockers: [], missing: ["total"] });
    const fill = { by: "Reviewer One", values: { total: 3000, tags: [] } };
    expect(
      await rejection(loop.correct("run-001", { ...fill, notes: { customer: "Checked." } })),
    ).toBe("invalid_review");
    expect(
      await rejection(
        loop.correct("run-001", { ...fill, verdicts: [{ ...roundFlag, verdict: "right" }] }),
      ),
    ).toBe("invalid_review");
    expect(
      await loop.correct("run-001", {
        ...fill,
        citations: { total: [{ source: "get_order-1", at: "total" }] },
      }),
    ).toMatchObject({ status: "settled", values: cleanOffer().values });
  });
});

describe("reject", () => {
  it("closes a run in review without settling it", async () => {
    const { loop, ledger } = await inReview();
    expect(await loop.reject("run-001", { by: "Reviewer One", reason: "Wrong order" })).toEqual({
      status: "rejected",
      blockers: [],
      missing: [],
    });
    const events = await ledger.events("run-001");
    expect(of(events, "reviewed")).toMatchObject([
      {
        by: { kind: "person", name: "Reviewer One" },
        action: "reject",
        offerSeq: 3,
        reason: "Wrong order",
      },
    ]);
    expect(of(events, "settled")).toEqual([]);
    expect(await loop.getRun("run-001")).toMatchObject({ status: "rejected" });
    expect(await loop.waiting()).toEqual([]);
    expect(await rejection(loop.approve("run-001", { by: "Reviewer One", offerSeq: 3 }))).toBe(
      "not_in_review",
    );
    expect(await rejection(loop.reject("run-001", { by: "Reviewer One", reason: "Again" }))).toBe(
      "not_in_review",
    );
    expect(await rejection(loop.offer("run-001", cleanOffer()))).toBe("run_closed");
  });

  it("needs a person and a reason", async () => {
    const { loop } = await inReview();
    expect(await rejection(loop.reject("run-001", { by: "Reviewer One" } as never))).toBe(
      "invalid_review",
    );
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

type Loop = ReturnType<typeof setup>["loop"];

/** Starts a run, offers its order's own values and submits them; order-002 draws a flag. */
async function submitted(
  loop: Loop,
  mode: "complete" | "as_is" = "complete",
  orderId = "order-001",
) {
  const { runId } = await loop.startRun("toy_order", { orderId });
  await loop.lookup(runId, "get_order", { orderId });
  await loop.offer(runId, cleanOffer(orderId));
  return { runId, ...(await loop.submit(runId, mode)) };
}

/** Submits `count` clean runs one after another, returning each one's result in order. */
async function cleanRuns(loop: Loop, count: number) {
  const results = [];
  for (let i = 0; i < count; i += 1) results.push(await submitted(loop));
  return results;
}

const spotCheck = (every: number) => explainReason({ kind: "spot_check", every });

/** The 1-based positions of the results that went to a person. */
const reviewedAt = (results: readonly { result: string }[]) =>
  results.flatMap((r, i) => (r.result === "review" ? [i + 1] : []));

describe("spot checks at auto", () => {
  it("sends every 20th clean run to a person, with its reason explained, and settles the rest", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger);
    const results = await cleanRuns(loop, 41);
    expect(reviewedAt(results)).toEqual([20, 40]);
    for (const at of [20, 40]) {
      expect(results[at - 1]).toMatchObject({ result: "review", reasons: [spotCheck(20)] });
    }
    expect(spotCheck(20).message).toMatch(/one in every 20 clean runs/);
    for (const result of results.filter((r) => r.result === "settled")) {
      expect(result.reasons).toEqual([]);
    }
    const events = await ledger.events("run-020");
    expect(of(events, "submitted")).toMatchObject([
      { result: "review", reasons: [{ kind: "spot_check", every: 20 }] },
    ]);
    expect(of(events, "settled")).toEqual([]);
  });

  it("takes each contract's own share", async () => {
    const { loop } = setup(await autoLedger(), undefined, 3);
    const results = await cleanRuns(loop, 7);
    expect(reviewedAt(results)).toEqual([3, 6]);
    expect(results[2]?.reasons).toEqual([spotCheck(3)]);
  });

  it("still sends flagged, as is and exhausted runs to a person, and doesn't count them", async () => {
    const { loop } = setup(await autoLedger(), 2, 2);
    expect(await submitted(loop)).toMatchObject({ result: "settled" });
    const flagged = await submitted(loop, "complete", "order-002");
    expect(flagged.result).toBe("review");
    expect(flagged.reasons.map((r) => r.kind)).toEqual(["flag"]);
    const asIs = await submitted(loop, "as_is");
    expect(asIs.result).toBe("review");
    expect(asIs.reasons.map((r) => r.kind)).toEqual(["as_is"]);

    const { runId } = await loop.startRun("toy_order", { orderId: "order-001" });
    await loop.lookup(runId, "get_order", { orderId: "order-001" });
    await loop.offer(runId, { ...cleanOffer(), values: { ...cleanOffer().values, total: 1 } });
    const blocked = await loop.submit(runId, "complete");
    expect(blocked.result).toBe("blocked");
    expect(blocked.reasons.map((r) => r.kind)).toEqual(["blocker"]);
    const exhaustedRun = await loop.submit(runId, "complete");
    expect(exhaustedRun.result).toBe("review");
    expect(exhaustedRun.reasons.map((r) => r.kind)).toEqual(["blocker", "exhausted"]);
    expect((await loop.getRun(runId)).status).toBe("review");

    // Only the first run was clean, so the next clean one is the 2nd: the spot check.
    expect(await submitted(loop)).toMatchObject({ result: "review", reasons: [spotCheck(2)] });
  });

  it("never spot checks at assist, where every run already goes to a person", async () => {
    const { loop } = setup(new MemoryLedger(), undefined, 1);
    for (const result of await cleanRuns(loop, 3)) {
      expect(result.result).toBe("review");
      expect(result.reasons.map((r) => r.kind)).toEqual(["assist"]);
    }
  });

  it("doesn't count clean runs made while the population was at assist", async () => {
    const ledger = new MemoryLedger();
    const { loop } = setup(ledger, undefined, 3);
    for (const { runId } of await cleanRuns(loop, 4)) {
      await loop.approve(runId, { by: "reviewer-one", offerSeq: 3 });
    }
    await decide(ledger, "promote");
    expect(reviewedAt(await cleanRuns(loop, 4))).toEqual([3]);
  });

  it("goes on counting from the population's earlier runs at auto after a demotion", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger, undefined, 3);
    expect(reviewedAt(await cleanRuns(loop, 2))).toEqual([]);
    await decide(ledger, "demote");
    expect((await submitted(loop)).reasons.map((r) => r.kind)).toEqual(["assist"]);
    await decide(ledger, "promote");
    await decide(ledger, "keep");
    expect(reviewedAt(await cleanRuns(loop, 4))).toEqual([1, 4]);
  });

  it("counts each population on its own", async () => {
    const ledger = await autoLedger();
    await decide(ledger, "promote", `${POPULATION} label=b`);
    const { loop } = setup(ledger, undefined, 2);
    const run = async (label?: string) => {
      const { runId } = await loop.startRun(
        "toy_order",
        { orderId: "order-001" },
        label === undefined ? {} : { label },
      );
      await loop.lookup(runId, "get_order", { orderId: "order-001" });
      await loop.offer(runId, cleanOffer());
      return (await loop.submit(runId, "complete")).result;
    };
    expect([await run(), await run("b"), await run("b"), await run()]).toEqual([
      "settled",
      "settled",
      "review",
      "review",
    ]);
  });

  it("takes the default share for a run recorded before the share was kept", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger, undefined, 3);
    expect(reviewedAt(await cleanRuns(loop, 19))).toEqual([3, 6, 9, 12, 15, 18]);
    const [first] = await ledger.runs();
    if (first === undefined) throw new Error("A run started");
    const { seq: _seq, spotCheckEvery: _every, ...older } = first;
    await ledger.append({ ...older, runId: "run-older" });
    await loop.lookup("run-older", "get_order", { orderId: "order-001" });
    await loop.offer("run-older", cleanOffer());
    // The 20th clean run: a spot check under the default share, though not under the loop's 3.
    expect(await loop.submit("run-older", "complete")).toMatchObject({
      result: "review",
      reasons: [spotCheck(20)],
    });
  });

  it("picks one spot check when two runs of a population submit at once", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger, undefined, 2);
    for (const runId of ["run-001", "run-002"]) {
      await loop.startRun("toy_order", { orderId: "order-001" });
      await loop.lookup(runId, "get_order", { orderId: "order-001" });
      await loop.offer(runId, cleanOffer());
    }
    const results = await Promise.all([
      loop.submit("run-001", "complete"),
      loop.submit("run-002", "complete"),
    ]);
    expect(results.map((r) => r.result)).toEqual(["settled", "review"]);
  });
});

describe("settlement at auto", () => {
  it("is final: a run that settled on its own takes no review", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger);
    const { runId, result, values } = await submitted(loop);
    expect(result).toBe("settled");
    const before = await ledger.events(runId);
    expect(await rejection(loop.approve(runId, { by: "reviewer-one", offerSeq: 3 }))).toBe(
      "not_in_review",
    );
    expect(
      await rejection(loop.correct(runId, { by: "reviewer-one", values: { total: 3100 } })),
    ).toBe("not_in_review");
    expect(await rejection(loop.reject(runId, { by: "reviewer-one", reason: "Late" }))).toBe(
      "not_in_review",
    );
    expect(await ledger.events(runId)).toEqual(before);
    expect(await loop.getRun(runId)).toMatchObject({ status: "settled", values });
  });

  it("comes once to a spot-checked run, through the person's approval", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger, undefined, 1);
    const { runId, result } = await submitted(loop);
    expect(result).toBe("review");
    expect(await loop.approve(runId, { by: "reviewer-one", offerSeq: 3 })).toMatchObject({
      status: "settled",
    });
    expect(await rejection(loop.approve(runId, { by: "reviewer-one", offerSeq: 3 }))).toBe(
      "not_in_review",
    );
    expect(await rejection(loop.reject(runId, { by: "reviewer-one", reason: "Late" }))).toBe(
      "not_in_review",
    );
    const settled = of(await ledger.events(runId), "settled");
    expect(settled).toMatchObject([{ by: { kind: "person", name: "reviewer-one" } }]);
    expect(settled[0]?.via.type).toBe("reviewed");
  });

  it("comes once to a spot-checked run, through the person's correction", async () => {
    const ledger = await autoLedger();
    const { loop } = setup(ledger, undefined, 1);
    const { runId, result } = await submitted(loop);
    expect(result).toBe("review");
    const corrected = await loop.correct(runId, {
      by: "reviewer-one",
      values: { tags: [{ label: "synthetic" }] },
    });
    expect(corrected.status).toBe("settled");
    expect(
      await rejection(loop.correct(runId, { by: "reviewer-one", values: { total: 3100 } })),
    ).toBe("not_in_review");
    expect(of(await ledger.events(runId), "settled")).toHaveLength(1);
  });
});

describe("a spot-checked run", () => {
  it("shows as waiting for review with its reason, and an auto-settled run doesn't", async () => {
    const { loop } = setup(await autoLedger(), undefined, 2);
    await cleanRuns(loop, 3);
    const view = await loop.getRun("run-002");
    expect(view).toEqual({
      runId: "run-002",
      contract: { name: "toy_order", version: 2 },
      population: POPULATION,
      status: "review",
      reasons: [spotCheck(2)],
    });
    expect(await loop.waiting()).toEqual([view]);
    expect(await loop.waiting({ population: POPULATION })).toEqual([view]);
    expect((await loop.getRun("run-001")).status).toBe("settled");
    expect((await loop.getRun("run-003")).status).toBe("settled");
  });
});
