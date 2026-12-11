import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { type LabeledCase, MemoryLedger, type StoredEventOf } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import {
  type FulfillContext,
  NO_RECORDED_ANSWERS,
  replayAgain,
  replayCase,
  run,
  type ScriptStep,
  scriptedFulfiller,
  tryReplay,
} from "./index.ts";

// The live catalog: replay must never reach it, so every call is counted.
const catalog = new Map([
  ["item-001", { label: "Item item-001", cents: 1200 }],
  ["item-002", { label: "Item item-002", cents: 900 }],
]);
let liveCalls = 0;

const findItem = lookup({
  name: "find_item",
  description: "One catalog item by id.",
  input: z.object({ id: z.string(), region: z.string().default("north") }),
  output: z.object({ label: z.string(), cents: z.number().int() }),
  run: ({ id }) => {
    liveCalls += 1;
    const item = catalog.get(id);
    if (item === undefined) throw new Error(`No item "${id}"`);
    return item;
  },
});

const itemNote = defineContract({
  name: "item_note",
  version: 1,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string() }),
  lookups: [findItem],
  fields: {
    label: extracted(z.string()),
    cents: extracted(z.number().int()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "note_names_label",
      severity: "blocker",
      covers: ["label", "note"],
      run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
    },
  ],
});

type ItemInput = z.output<typeof itemNote.input>;

/** Looks the item up, then offers its label and price with a note naming it. */
async function noteFor(
  { input, lookup: call }: FulfillContext<ItemInput>,
  args: Record<string, unknown> = { id: input.itemId },
) {
  const { sourceId, result } = await call("find_item", args);
  const item = result as { label: string; cents: number };
  return {
    values: { label: item.label, cents: item.cents, note: `${item.label} is in stock.` },
    citations: {
      label: [{ source: sourceId, at: "label" }],
      cents: [{ source: sourceId, at: "cents" }],
      note: [{ source: sourceId }],
    },
  };
}

/** One labeled case: an agent fills the item's note live, and a person approves it. */
async function labeledCase(
  itemId: string,
  step: ScriptStep<ItemInput> = (context) => noteFor(context),
): Promise<LabeledCase> {
  const ledger = new MemoryLedger();
  const api = createLoop({
    ledger,
    contracts: [itemNote],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => `run-${itemId}`,
  });
  const agent = scriptedFulfiller({ name: "toy_agent", steps: [step] });
  const filled = await run(itemNote, { itemId }, agent, { api });
  const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
  await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  const [labeled] = await ledger.cases();
  if (labeled === undefined) throw new Error("The approval made no case");
  return labeled;
}

const plain = scriptedFulfiller<ItemInput>({ name: "plain_note", steps: [(c) => noteFor(c)] });

function lookupsOf(events: readonly { type: string }[]) {
  return events.filter(
    (event): event is StoredEventOf<"lookup_called"> => event.type === "lookup_called",
  );
}

describe("replayCase", () => {
  it("serves the case's recorded results again, calling nothing live", async () => {
    const labeled = await labeledCase("item-001");
    // The catalog has changed since the case was labeled; replay still sees what the agent saw.
    catalog.set("item-001", { label: "Item item-001", cents: 1500 });
    liveCalls = 0;
    const replay = await replayCase(itemNote, labeled, plain);
    catalog.set("item-001", { label: "Item item-001", cents: 1200 });

    expect(liveCalls).toBe(0);
    expect(replay.error).toBeUndefined();
    expect(replay.draft?.values).toEqual(labeled.acceptedValues);
    expect(replay.findings).toEqual([]);
    expect(lookupsOf(replay.events).map((event) => event.result)).toEqual(
      labeled.lookups.map((call) => call.result),
    );
  });

  it("gives the fulfiller the case's input, and starts the run when the case did", async () => {
    const labeled = await labeledCase("item-002");
    const seen: unknown[] = [];
    const watching = scriptedFulfiller<ItemInput>({
      name: "watching",
      steps: [
        (context) => {
          seen.push(context.input);
          return noteFor(context);
        },
      ],
    });
    const replay = await replayCase(itemNote, labeled, watching);
    expect(seen).toEqual([{ itemId: "item-002" }]);
    expect(replay.events[0]).toMatchObject({
      type: "run_started",
      at: labeled.startedAt,
      input: labeled.input,
      fulfiller: watching.identity,
    });
  });

  it("matches arguments as canonical JSON, after the lookup's schema parses them", async () => {
    const labeled = await labeledCase("item-001", (context) =>
      noteFor(context, { region: "north", id: "item-001" }),
    );
    // Key order differs, and the default fills in the region the agent named.
    const replay = await replayCase(itemNote, labeled, plain);
    expect(replay.error).toBeUndefined();
    expect(replay.draft?.values).toEqual(labeled.acceptedValues);
  });

  it("fails a call the case never made, and records it as a failed lookup", async () => {
    const labeled = await labeledCase("item-001");
    const elsewhere = scriptedFulfiller<ItemInput>({
      name: "elsewhere",
      steps: [(context) => noteFor(context, { id: "item-002" })],
    });
    liveCalls = 0;
    const replay = await replayCase(itemNote, labeled, elsewhere);

    expect(liveCalls).toBe(0);
    expect(replay.draft).toBeUndefined();
    expect(replay.error).toMatch(
      /never called find_item with \{"id":"item-002","region":"north"\}/,
    );
    expect(lookupsOf(replay.events)).toMatchObject([
      { lookup: "find_item", args: { id: "item-002" }, result: { ok: false } },
    ]);
  });

  it("fails a call again that failed in the case, and serves calls in the order made", async () => {
    // The agent's first call failed, then it retried and got the item.
    let attempt = 0;
    const flaky = lookup({
      ...findItem,
      run: (args) => {
        attempt += 1;
        if (attempt === 1) throw new Error("The catalog timed out");
        return findItem.run(args);
      },
    });
    const flakyNote = defineContract({ ...itemNote, lookups: [flaky] });
    const ledger = new MemoryLedger();
    const api = createLoop({
      ledger,
      contracts: [flakyNote],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-flaky",
    });
    const retrying: ScriptStep<ItemInput> = async (context) => {
      await context.lookup("find_item", { id: "item-001" }).catch(() => undefined);
      return noteFor(context);
    };
    const agent = scriptedFulfiller({ name: "toy_agent", steps: [retrying] });
    const filled = await run(flakyNote, { itemId: "item-001" }, agent, { api });
    await api.approve(filled.runId, {
      by: "reviewer-one",
      offerSeq: filled.attempts.at(-1)?.offerResult.offerSeq ?? 0,
    });
    const [labeled] = await ledger.cases();
    if (labeled === undefined) throw new Error("The approval made no case");

    const once = await replayCase(flakyNote, labeled, plain);
    expect(once.error).toMatch(/The catalog timed out/);

    const again = await replayCase(flakyNote, labeled, agent);
    expect(again.error).toBeUndefined();
    expect(again.draft?.values).toEqual(labeled.acceptedValues);

    // Past the calls recorded, the last result is served again.
    const thrice = scriptedFulfiller<ItemInput>({
      name: "thrice",
      steps: [
        async (context) => {
          await context.lookup("find_item", { id: "item-001" }).catch(() => undefined);
          await context.lookup("find_item", { id: "item-001" });
          return noteFor(context);
        },
      ],
    });
    const more = await replayCase(flakyNote, labeled, thrice);
    expect(lookupsOf(more.events).map((event) => event.result.ok)).toEqual([false, true, true]);
  });

  it("refuses a case of another contract or version", async () => {
    const labeled = await labeledCase("item-001");
    const next = defineContract({ ...itemNote, version: 2 });
    await expect(replayCase(next, labeled, plain)).rejects.toThrow(
      /fills item_note version 1, not item_note version 2/,
    );
  });

  it("refuses a case filled from upstream runs, which the loop can't start a run from yet", async () => {
    const labeled = await labeledCase("item-001");
    const downstream: LabeledCase = {
      ...labeled,
      upstream: [
        {
          dependency: "item",
          runId: "run-upstream",
          offerSeq: 3,
          values: { label: "Item item-001" },
          sourceId: "upstream-item",
          requirePriorSettlement: true,
        },
      ],
    };
    await expect(replayCase(itemNote, downstream, plain)).rejects.toThrow(/upstream runs/);
  });

  it("lets the loop's error through as the replay's when the run can't start", async () => {
    const labeled = await labeledCase("item-001");
    const replay = await replayCase(itemNote, { ...labeled, input: { itemId: 7 } }, plain);
    expect(replay.runId).toBeUndefined();
    expect(replay.events).toEqual([]);
    expect(replay.error).toMatch(/itemId/);
  });
});

describe("replayCase on a contract with a judgment", () => {
  const friendlyNote = defineContract({
    ...itemNote,
    name: "friendly_note",
    judgment: {
      model: { provider: "synthetic", id: "judge-1" },
      questions: {
        friendly: { ask: "Does the note read friendly?", covers: ["note"], answer: z.boolean() },
      },
      judge: (answers: { friendly: boolean }) =>
        answers.friendly
          ? []
          : [
              {
                severity: "flag" as const,
                questions: ["friendly" as const],
                path: "note",
                message: "Reads unfriendly.",
              },
            ],
    },
  });

  async function judgedCase(): Promise<{ labeled: LabeledCase; key: string }> {
    const ledger = new MemoryLedger();
    const api = createLoop({
      ledger,
      contracts: [friendlyNote],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-judged",
      judgment: async () => ({ ok: true, answers: { friendly: false }, cached: false, costUsd: 0 }),
    });
    const agent = scriptedFulfiller<ItemInput>({ name: "toy_agent", steps: [(c) => noteFor(c)] });
    const filled = await run(friendlyNote, { itemId: "item-001" }, agent, { api });
    await api.approve(filled.runId, {
      by: "reviewer-one",
      offerSeq: filled.attempts.at(-1)?.offerResult.offerSeq ?? 0,
      verdicts: [
        { checkId: "judgment", path: ["note"], questions: ["friendly"], verdict: "wrong" },
      ],
    });
    const [labeled] = await ledger.cases();
    const judged = (await ledger.events("run-judged")).find((event) => event.type === "judged");
    if (labeled === undefined || judged?.type !== "judged") throw new Error("No judged case");
    return { labeled, key: judged.key };
  }

  it("judges from the recorded answers for the request's key", async () => {
    const { labeled, key } = await judgedCase();
    const recorded = new Map([[key, { friendly: false }]]);
    const replay = await replayCase(friendlyNote, labeled, plain, {
      answers: (k) => recorded.get(k),
    });
    expect(replay.judged).toBe(true);
    expect(replay.judgmentError).toBeUndefined();
    expect(replay.findings).toMatchObject([{ checkKind: "judgment", path: ["note"] }]);
  });

  it("fails the judgment, calling no model, when no answers are recorded for the request", async () => {
    const { labeled } = await judgedCase();
    const replay = await replayCase(friendlyNote, labeled, plain);
    expect(replay.judged).toBe(false);
    expect(replay.judgmentError).toBe(NO_RECORDED_ANSWERS);
    expect(replay.findings).toEqual([]);
  });
});

describe("replayAgain under a later version", () => {
  // Version 2 adds a field and a lookup, and reads the input with a default it lacked.
  const findStock = lookup({
    name: "find_stock",
    description: "How many of an item are on hand.",
    input: z.object({ id: z.string() }),
    output: z.object({ onHand: z.number().int() }),
    run: () => {
      liveCalls += 1;
      return { onHand: 4 };
    },
  });
  const itemNoteV2 = defineContract({
    name: "item_note",
    version: 2,
    source: import.meta.url,
    description: itemNote.description,
    input: z.object({ itemId: z.string(), currency: z.string().default("USD") }),
    lookups: [findItem, findStock],
    fields: { ...itemNote.fields, tone: derived(z.enum(["plain", "warm"]).optional()) },
    checks: [
      {
        id: "note_names_label",
        severity: "blocker",
        covers: ["label", "note"],
        run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
      },
    ],
  });
  type ItemInputV2 = z.output<typeof itemNoteV2.input>;

  const warm = scriptedFulfiller<ItemInputV2>({
    name: "warm_note",
    steps: [
      async (context) => {
        const offer = await noteFor(context as unknown as FulfillContext<ItemInput>);
        return { ...offer, values: { ...offer.values, tone: "warm" } };
      },
    ],
  });

  it("fills an earlier version's case under this one, from what the case recorded", async () => {
    const labeled = await labeledCase("item-001");
    const seen: unknown[] = [];
    const watching = scriptedFulfiller<ItemInputV2>({
      name: "watching",
      steps: [
        (context) => {
          seen.push(context.input);
          return warm.fulfill(context);
        },
      ],
    });
    liveCalls = 0;
    const replay = await replayAgain(itemNoteV2, labeled, watching, { label: "nightly" });

    expect(liveCalls).toBe(0);
    expect(replay.error).toBeUndefined();
    expect(replay.unserved).toBeUndefined();
    // The input is parsed by version 2's schema, its default filled in.
    expect(seen).toEqual([{ itemId: "item-001", currency: "USD" }]);
    expect(replay.events[0]).toMatchObject({
      type: "run_started",
      at: labeled.startedAt,
      contract: { name: "item_note", version: 2 },
      label: "nightly",
    });
    expect(replay.draft?.values).toEqual({ ...labeled.acceptedValues, tone: "warm" });
  });

  it("names a call the case never made, a lookup it never called included", async () => {
    const labeled = await labeledCase("item-001");
    const stocked = scriptedFulfiller<ItemInputV2>({
      name: "stocked",
      steps: [
        async (context) => {
          await context.lookup("find_stock", { id: context.input.itemId }).catch(() => undefined);
          return warm.fulfill(context);
        },
      ],
    });
    liveCalls = 0;
    const replay = await replayAgain(itemNoteV2, labeled, stocked);
    expect(liveCalls).toBe(0);
    // The fulfiller went on without it, but what it offered rests on a call replay couldn't serve.
    expect(replay.draft).toBeDefined();
    expect(replay.unserved).toMatch(/never called find_stock with \{"id":"item-001"\}/);
  });

  describe("tryReplay", () => {
    it("replays a case whose input parses and whose calls were all recorded", async () => {
      const labeled = await labeledCase("item-001");
      const outcome = await tryReplay(itemNoteV2, labeled, warm);
      expect(outcome).toMatchObject({ replayable: true, replay: { runId: expect.any(String) } });
    });

    it("reports a case whose input doesn't parse under this version, running nothing", async () => {
      const labeled = await labeledCase("item-001");
      const strict = defineContract({
        ...itemNoteV2,
        input: z.object({
          itemId: z.string(),
          currency: z.string().default("USD"),
          shelfId: z.string(),
        }),
      });
      let fulfilled = 0;
      const counting = scriptedFulfiller<ItemInputV2>({
        name: "counting",
        steps: [
          (context) => {
            fulfilled += 1;
            return warm.fulfill(context);
          },
        ],
      });
      const outcome = await tryReplay(strict, labeled, counting);
      expect(outcome).toEqual({
        replayable: false,
        reason: expect.stringMatching(/^Its input doesn't parse under version 2: .*shelfId/s),
      });
      expect(fulfilled).toBe(0);
    });

    it("reports a case the fulfiller called a lookup on with arguments it never recorded", async () => {
      const labeled = await labeledCase("item-001");
      const elsewhere = scriptedFulfiller<ItemInputV2>({
        name: "elsewhere",
        steps: [(context) => noteFor(context as never, { id: "item-002" })],
      });
      expect(await tryReplay(itemNoteV2, labeled, elsewhere)).toEqual({
        replayable: false,
        reason: expect.stringMatching(/never called find_item with \{"id":"item-002"/),
      });
    });

    it("reports a case filled from upstream runs", async () => {
      const labeled = await labeledCase("item-001");
      const downstream: LabeledCase = {
        ...labeled,
        upstream: [
          {
            dependency: "item",
            runId: "run-upstream",
            offerSeq: 3,
            values: { label: "Item item-001" },
            sourceId: "upstream-item",
            requirePriorSettlement: true,
          },
        ],
      };
      expect(await tryReplay(itemNoteV2, downstream, warm)).toEqual({
        replayable: false,
        reason: expect.stringMatching(/upstream runs/),
      });
    });

    it("keeps a case replayable when the fulfiller fails on its own", async () => {
      const labeled = await labeledCase("item-001");
      const broken = scriptedFulfiller<ItemInputV2>({
        name: "broken",
        steps: [
          () => {
            throw new Error("The model timed out");
          },
        ],
      });
      const outcome = await tryReplay(itemNoteV2, labeled, broken);
      expect(outcome).toMatchObject({
        replayable: true,
        replay: { draft: undefined, error: "The model timed out" },
      });
    });
  });

  it("refuses a case of a later version or another contract", async () => {
    const labeled = await labeledCase("item-001");
    await expect(
      replayAgain(itemNote, { ...labeled, contract: { name: "item_note", version: 2 } }, plain),
    ).rejects.toThrow(/fills item_note version 2, not item_note version 1 or earlier/);
    await expect(
      replayAgain(itemNote, { ...labeled, contract: { name: "other", version: 1 } }, plain),
    ).rejects.toThrow(/fills other version 1/);
  });
});

describe("replayAgain on a contract with a judgment", () => {
  const friendly = defineContract({
    ...itemNote,
    name: "friendly_note",
    judgment: {
      model: { provider: "synthetic", id: "judge-1" },
      questions: {
        friendly: { ask: "Does the note read friendly?", covers: ["note"], answer: z.boolean() },
      },
      judge: () => [],
    },
  });

  it("asks the source given only for a request the recorded answers lack", async () => {
    const labeled = {
      ...(await labeledCase("item-001")),
      contract: { name: "friendly_note", version: 1 },
    };
    const asked: string[] = [];
    const source = async (request: { key: string }) => {
      asked.push(request.key);
      return { ok: true as const, answers: { friendly: true }, cached: false, costUsd: 0.01 };
    };
    const live = await replayAgain(friendly, labeled, plain, { judgment: source });
    expect(live.judged).toBe(true);
    expect(asked).toHaveLength(1);

    const [key = ""] = asked;
    const recorded = await replayAgain(friendly, labeled, plain, {
      answers: (k) => (k === key ? { friendly: true } : undefined),
      judgment: source,
    });
    expect(recorded.judged).toBe(true);
    expect(asked).toHaveLength(1);
  });
});
