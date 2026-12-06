import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { type Ledger, MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { CLIENT_CALLOUT, type StatsReport } from "../stats/index.ts";
import { createHandlers, type HandlerOptions } from "./create.ts";
import { FakeReview } from "./fake-review.ts";
import { CommandFailure } from "./handlers.ts";

const ORDERS: Record<string, { customer: string; total: number }> = {
  "order-001": { customer: "Customer 1", total: 3000 },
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

const contract = defineContract({
  name: "order_note",
  version: 1,
  source: import.meta.url,
  description: "One order's customer and total, with a note for the file.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "total_matches_order",
      severity: "blocker",
      covers: ["total"],
      run: (values, context) => {
        const call = context.recorded("get_order").at(-1);
        return call === undefined || values.total === call.result.total
          ? []
          : [{ path: "total", message: `The order's total is ${call.result.total}` }];
      },
    },
  ],
});

const clean = (note: string, total = 3000) => ({
  values: { customer: "Customer 1", total, note },
  citations: {
    customer: [{ source: "get_order-1", at: "customer" }],
    total: [{ source: "get_order-1", at: "total" }],
    note: [{ source: "get_order-1" }],
  },
});

/**
 * Three runs through the real loop, a minute apart from the first of March: one a client's
 * agent filled and a person approved, one the same client left blocked, and one started
 * directly that a person corrected.
 */
async function recordedLedger(): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  let ticks = 0;
  let runs = 0;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  const client = { client: { name: "desk-client", version: "1.4.2" }, label: "trial" };

  await loop.startRun("order_note", { orderId: "order-001" }, client);
  await loop.lookup("run-001", "get_order", { orderId: "order-001" });
  const approved = await loop.offer("run-001", clean("Paid in full."));
  await loop.submit("run-001", "complete");
  await loop.approve("run-001", { by: "reviewer-one", offerSeq: approved.offerSeq });

  await loop.startRun("order_note", { orderId: "order-001" }, client);
  await loop.lookup("run-002", "get_order", { orderId: "order-001" });
  await loop.offer("run-002", clean("Paid in full.", 3100));
  await loop.submit("run-002", "complete");

  await loop.startRun("order_note", { orderId: "order-001" });
  await loop.lookup("run-003", "get_order", { orderId: "order-001" });
  await loop.offer("run-003", clean("Paid"));
  await loop.submit("run-003", "complete");
  await loop.correct("run-003", { by: "reviewer-one", values: { note: "Paid in full." } });
  return ledger;
}

function setup(ledger: Ledger, options: Partial<HandlerOptions> = {}) {
  const lines: string[] = [];
  const opened: string[] = [];
  const handlers = createHandlers({
    openReview: () => new FakeReview(),
    openLedger: async (db) => {
      opened.push(db);
      return ledger;
    },
    // Two days on: the blocked run has sat past its 24-hour idle limit.
    now: () => "2026-03-03T09:00:00.000Z",
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
    importModule: async (path) => {
      if (path === "order-note.ts") return { contract };
      throw new Error(`no module ${path}`);
    },
    ...options,
  });
  return { lines, opened, handlers };
}

const args = { db: "runs.db", contracts: [], json: false };

describe("stats", () => {
  it("prints each population's block from the ledger it opens, the client's as labeled", async () => {
    const { lines, opened, handlers } = setup(await recordedLedger());
    await handlers.stats(args);
    expect(opened).toEqual(["runs.db"]);
    expect(lines[0]).toBe("Stats at 2026-03-03T09:00:00.000Z");
    expect(lines).toContain("order_note@1 client=desk-client@1 label=trial");
    expect(lines).toContain(
      "  source    client desk-client 1, label trial, as labeled (versions seen: 1.4.2)",
    );
    expect(lines).toContain(`  ${CLIENT_CALLOUT}`);
    expect(lines).toContain("    abandoned               1");
    expect(lines).toContain("order_note@1");
    expect(lines.filter((line) => line.includes(CLIENT_CALLOUT))).toHaveLength(1);
  });

  it("prints the report as JSON with --json", async () => {
    const { lines, handlers } = setup(await recordedLedger());
    await handlers.stats({ ...args, json: true });
    expect(lines[1]).toBe('  "at": "2026-03-03T09:00:00.000Z",');
    const report = JSON.parse(lines.join("\n")) as StatsReport;
    const [client, direct] = report.populations;
    expect(client).toMatchObject({
      population: "order_note@1 client=desk-client@1 label=trial",
      runs: 2,
      callout: CLIENT_CALLOUT,
      firstOfferPassRate: { count: 1, of: 2 },
      offersPerSettlement: 1,
      outcomes: { settledAfterReview: 1, abandoned: 1 },
      reviewRate: { person: { count: 1, of: 2 }, automated: { count: 0, of: 2 } },
      cases: { person: 1, automated: 0 },
    });
    expect(direct).toMatchObject({
      population: "order_note@1",
      source: { kind: "direct" },
      outcomes: { settledAfterReview: 1 },
    });
    expect(direct?.fields.find((field) => field.field === "note")).toMatchObject({
      person: { reviewed: 1, corrected: 1 },
      changes: { text: { count: 1, charsChanged: [9] } },
    });
    expect(report.versionCurves.map((curve) => [curve.source, curve.field])).toContainEqual([
      "",
      "note",
    ]);
  });

  it("lists checks that never fired when given the contracts, for one population", async () => {
    const { lines, handlers } = setup(await recordedLedger());
    await handlers.stats({
      ...args,
      json: true,
      contracts: ["order-note.ts"],
      population: "order_note@1",
    });
    const report = JSON.parse(lines.join("\n")) as StatsReport;
    expect(report.populations.map((p) => p.population)).toEqual(["order_note@1"]);
    const rows = report.populations[0]?.findings.map(
      (row) => `${row.checkId} ${row.field} ${row.findings}`,
    );
    expect(rows).toContain("total_matches_order total 0");
    expect(rows).toContain("extracted_matches_source customer 0");
  });

  it("shows each population's readings with their runs, in text and in JSON", async () => {
    // Three runs whose note a person rewrote without citing the order: no check covers the
    // note, and the fact came from outside the lookup.
    const ledger = new MemoryLedger();
    let ticks = 0;
    let runs = 0;
    const loop = createLoop({
      ledger,
      contracts: [contract],
      now: () => new Date(Date.UTC(2026, 2, 1, 9, ticks++)).toISOString(),
      newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    });
    for (const runId of ["run-001", "run-002", "run-003"]) {
      await loop.startRun("order_note", { orderId: "order-001" });
      await loop.lookup(runId, "get_order", { orderId: "order-001" });
      await loop.offer(runId, clean("Paid"));
      await loop.submit(runId, "complete");
      await loop.correct(runId, { by: "reviewer-one", values: { note: "Paid in full." } });
    }

    const text = setup(ledger);
    await text.handlers.stats({ ...args, contracts: ["order-note.ts"] });
    const start = text.lines.indexOf(
      "  Readings, suggestions only: none changes the contract by itself",
    );
    expect(text.lines.slice(start + 1)).toEqual([
      "    field note: a person corrected it in 3 of 3 (100%) reviews, and no check covers it",
      "      runs run-001, run-002, run-003",
      "    field note: a person's correction cited no lookup result in 3 of 3 (100%) runs, so the lookups may lack the fact",
      "      runs run-001, run-002, run-003",
    ]);

    const json = setup(ledger);
    await json.handlers.stats({ ...args, json: true });
    const report = JSON.parse(json.lines.join("\n")) as StatsReport;
    expect(report.populations[0]?.readings).toEqual({
      found: [
        {
          kind: "uncited_correction",
          population: "order_note@1",
          field: "note",
          uncited: { count: 3, of: 3 },
          runIds: ["run-001", "run-002", "run-003"],
        },
      ],
      // Without the contract, which fields no check covers is said to be unknown, not none.
      unread: [
        {
          kind: "uncovered_field",
          reason:
            "No contracts were given, so which fields no check covers can't be worked out; give order_note@1.",
        },
      ],
    });
  });

  it("fails, saying what it lacks, without a ledger to open or a clock", async () => {
    const failure = async (options: Partial<HandlerOptions>) => {
      const handlers = createHandlers({
        openReview: () => new FakeReview(),
        output: { out: () => {}, err: () => {} },
        ...options,
      });
      const error = await handlers.stats(args).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (!(error instanceof CommandFailure)) throw new Error("Expected a CommandFailure");
      return error.problems;
    };
    expect(await failure({ now: () => "2026-03-03T09:00:00.000Z" })).toEqual([
      "stillpoint stats isn't available here: it needs a ledger to open",
    ]);
    expect(await failure({ openLedger: async () => new MemoryLedger() })).toEqual([
      "stillpoint stats isn't available here: it needs a clock to read",
    ]);
    expect(await failure({})).toEqual([
      "stillpoint stats isn't available here: it needs a ledger to open and a clock to read",
    ]);
  });

  it("fails as the other commands do when a contracts module won't load", async () => {
    const { handlers } = setup(await recordedLedger());
    await expect(handlers.stats({ ...args, contracts: ["missing.ts"] })).rejects.toThrow(
      "missing.ts: couldn't import it",
    );
  });
});
