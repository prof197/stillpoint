import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { type Ledger, MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { buildCase, caseHash, type PromotionCase } from "../promotion/index.ts";
import { createHandlers, type HandlerOptions } from "./create.ts";
import { FakeReview } from "./fake-review.ts";
import { CommandFailure } from "./handlers.ts";

const ORDER = { customer: "Customer 1", total: 3000 };

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: async () => ORDER,
});

const definition = {
  name: "order_note",
  source: import.meta.url,
  description: "One order's customer and total, with a note for the file.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int()),
    note: derived(z.string()),
  },
};

const v1 = defineContract({ ...definition, version: 1, checks: [] });

/** A check-only change, so version 1's runs carry over through replay. */
const v2 = defineContract({
  ...definition,
  version: 2,
  checks: [
    {
      id: "note_says_paid",
      severity: "flag",
      covers: ["note"],
      run: (values) =>
        /paid/i.test(values.note) ? [] : [{ path: "note", message: "The note doesn't say paid" }],
    },
  ],
});

const offer = (note: string) => ({
  values: { customer: "Customer 1", total: 3000, note },
  citations: {
    customer: [{ source: "get_order-1", at: "customer" }],
    total: [{ source: "get_order-1", at: "total" }],
    note: [{ source: "get_order-1" }],
  },
});

/** Two runs of version 1 and one of version 2 through the real loop, each approved. */
async function recordedLedger(): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  let ticks = 0;
  let runs = 0;
  const options = {
    ledger,
    now: () => new Date(Date.UTC(2026, 2, 1, 9, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  };
  const loops = [
    createLoop({ ...options, contracts: [v1] }),
    createLoop({ ...options, contracts: [v2] }),
  ];
  const notes = [
    [0, "Paid in full."],
    [0, "Settled."],
    [1, "Paid in full."],
  ] as const;
  for (const [index, note] of notes) {
    const loop = loops[index];
    if (loop === undefined) throw new Error("no loop");
    const { runId } = await loop.startRun("order_note", { orderId: "order-001" });
    await loop.lookup(runId, "get_order", { orderId: "order-001" });
    const made = await loop.offer(runId, offer(note));
    await loop.submit(runId, "complete");
    await loop.approve(runId, { by: "reviewer-one", offerSeq: made.offerSeq });
  }
  return ledger;
}

const NOW = "2026-03-03T09:00:00.000Z";

function setup(ledger: Ledger, options: Partial<HandlerOptions> = {}) {
  const lines: string[] = [];
  const opened: string[] = [];
  const handlers = createHandlers({
    openReview: () => new FakeReview(),
    openLedger: async (db) => {
      opened.push(db);
      return ledger;
    },
    now: () => NOW,
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
    importModule: async (path) => {
      if (path === "order-note.ts") return { v1, v2 };
      if (path === "order-note-v2.ts") return { v2 };
      throw new Error(`no module ${path}`);
    },
    ...options,
  });
  return { lines, opened, handlers };
}

const args = {
  db: "runs.db",
  contracts: ["order-note.ts"],
  population: "order_note@2",
  json: false,
};

describe("promote show", () => {
  it("prints the case read now, then the hash a decision names", async () => {
    const ledger = await recordedLedger();
    const { lines, opened, handlers } = setup(ledger);
    await handlers.promoteShow(args);
    const expected = await buildCase(ledger, "order_note@2", { contracts: [v1, v2], at: NOW });

    expect(opened).toEqual(["runs.db"]);
    expect(lines[0]).toBe("Promotion case for order_note@2");
    expect(lines).toContain(
      "Agreement, people (reviewer-one): 2 of 2 clean runs approved unchanged; at least 22.4% at 95% confidence",
    );
    expect(lines).toContain(
      "1 live and 1 replayed clean runs. Replayed runs ran under version 1 and were judged again under version 2; they count because the agent saw the same contract: only checks or code changed.",
    );
    expect(lines).toContain(
      "  run-002 (version 1): was clean, now findings: flag note_says_paid at note",
    );
    expect(lines.at(-1)).toBe(`Case ${caseHash(expected)}`);
  });

  it("prints the case and its hash as JSON with --json", async () => {
    const { lines, handlers } = setup(await recordedLedger());
    await handlers.promoteShow({ ...args, json: true });
    const printed = JSON.parse(lines.join("\n")) as { hash: string; case: PromotionCase };
    expect(printed.hash).toBe(caseHash(printed.case));
    expect(printed.case).toMatchObject({
      population: "order_note@2",
      readAt: NOW,
      rung: "assist",
      carryover: { agentView: "same", counts: true, replayed: 2 },
    });
  });

  it("names the hash promote decides on later, with every version of the contract given", async () => {
    const ledger = await recordedLedger();
    let now = NOW;
    const { lines, handlers } = setup(ledger, { now: () => now });
    await handlers.promoteShow({ ...args, json: true });
    const printed = JSON.parse(lines.join("\n")) as { hash: string };

    // A day later, with nothing recorded since: the case is built again and still matches.
    now = "2026-03-04T09:00:00.000Z";
    lines.length = 0;
    await handlers.decide({
      db: "runs.db",
      contracts: ["order-note.ts"],
      population: "order_note@2",
      action: "promote",
      by: "reviewer-one",
      reason: "Synthetic: every clean run agreed.",
      caseHash: printed.hash,
    });
    expect(lines).toEqual([
      `Promoted order_note@2 from assist to auto, by reviewer-one, on case ${printed.hash.slice(0, 12)}.`,
    ]);
    expect(await ledger.rungOf("order_note@2")).toBe("auto");
  });

  it("fails, saying so, when the population's contract version isn't given", async () => {
    const { handlers } = setup(await recordedLedger());
    const error = await handlers.promoteShow({ ...args, population: "order_note@3" }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(CommandFailure);
    expect((error as CommandFailure).problems).toEqual([
      "order_note@3 is filled by order_note@3, which order-note.ts don't export (they export order_note@1, order_note@2)",
    ]);
  });

  it("refuses two different contracts claiming one name and version", async () => {
    const { handlers } = setup(await recordedLedger(), {
      importModule: async (path) =>
        path === "a.ts"
          ? { v2 }
          : { v2: defineContract({ ...definition, version: 2, checks: [] }) },
    });
    const error = await handlers.promoteShow({ ...args, contracts: ["a.ts", "b.ts"] }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect((error as CommandFailure).problems).toEqual([
      "two contracts are order_note@2: a.ts#v2, b.ts#v2",
    ]);
  });

  it("fails, saying what it lacks, without a ledger to open or a clock", async () => {
    const failure = async (options: Partial<HandlerOptions>) => {
      const handlers = createHandlers({
        openReview: () => new FakeReview(),
        output: { out: () => {}, err: () => {} },
        ...options,
      });
      const error = await handlers.promoteShow(args).then(
        () => undefined,
        (caught: unknown) => caught,
      );
      if (!(error instanceof CommandFailure)) throw new Error("Expected a CommandFailure");
      return error.problems;
    };
    expect(await failure({ now: () => NOW })).toEqual([
      "stillpoint promote show isn't available here: it needs a ledger to open",
    ]);
    expect(await failure({})).toEqual([
      "stillpoint promote show isn't available here: it needs a ledger to open and a clock to read",
    ]);
  });
});
