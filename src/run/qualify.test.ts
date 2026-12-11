import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  extracted,
  hashJson,
  list,
  lookup,
} from "../contract/index.ts";
import { type LabeledCase, MemoryLedger, populationKey, qualifies } from "../ledger/index.ts";
import { createLoop, type OfferInput } from "../loop/index.ts";
import { type FulfillContext, qualify, run, type ScriptStep, scriptedFulfiller } from "./index.ts";

const catalog = new Map([
  ["item-001", { label: "Item item-001", cents: 1200 }],
  ["item-002", { label: "Item item-002", cents: 900 }],
  ["item-003", { label: "Item item-003", cents: 500 }],
]);

const findItem = lookup({
  name: "find_item",
  description: "One catalog item by id.",
  input: z.object({ id: z.string() }),
  output: z.object({ label: z.string(), cents: z.number().int() }),
  run: ({ id }) => {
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
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 40 ? [] : [{ path: "note", message: "Keep it short." }]),
    },
  ],
});

type ItemInput = z.output<typeof itemNote.input>;

/** An offer for the item, its note worded by `wording`. */
function noteStep(
  wording: (label: string) => string,
  change: (item: { label: string; cents: number }) => { label: string; cents: number } = (i) => i,
): ScriptStep<ItemInput> {
  return async ({ input, lookup: call }: FulfillContext<ItemInput>): Promise<OfferInput> => {
    const { sourceId, result } = await call("find_item", { id: input.itemId });
    const item = change(result as { label: string; cents: number });
    return {
      values: { label: item.label, cents: item.cents, note: wording(item.label) },
      citations: {
        label: [{ source: sourceId, at: "label" }],
        cents: [{ source: sourceId, at: "cents" }],
        note: [{ source: sourceId }],
      },
    };
  };
}

const agentWording = (label: string) => `${label} is in stock.`;

/**
 * The generated evals in miniature: an agent fills each item live and the reviewer approves,
 * except the item named to reject.
 */
async function generatedEvals(
  contract: AnyContract = itemNote,
  options: { readonly reject?: string; readonly step?: ScriptStep<ItemInput> } = {},
): Promise<LabeledCase[]> {
  const ledger = new MemoryLedger();
  let n = 0;
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => `run-00${++n}`,
  });
  const agent = scriptedFulfiller({
    name: "toy_agent",
    steps: [options.step ?? noteStep(agentWording)],
  });
  for (const itemId of catalog.keys()) {
    const filled = await run(contract, { itemId }, agent, { api });
    if (itemId === options.reject) {
      await api.reject(filled.runId, { by: "reviewer-one", reason: "Wrong catalog." });
      continue;
    }
    const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
    await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  }
  return [...(await ledger.cases())];
}

const AT = "2026-03-02T09:00:00Z";
const CI = { kind: "automated", name: "ci" } as const;

describe("qualify", () => {
  it("records a full replay under the fulfiller's population, counting settled cases only", async () => {
    const cases = await generatedEvals(itemNote, { reject: "item-002" });
    const ledger = new MemoryLedger();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const recorded = await qualify(itemNote, cases, swap, {
      ledger,
      at: AT,
      by: CI,
      label: "nightly",
    });

    const population = populationKey({
      contract: { name: "item_note", version: 1 },
      fulfiller: swap.identity,
      label: "nightly",
    });
    expect(recorded).toEqual({
      type: "qualified",
      seq: 1,
      population,
      at: AT,
      by: CI,
      contract: { name: "item_note", version: 1 },
      fulfiller: swap.identity,
      cases: {
        count: 2,
        hash: hashJson([
          { runId: "run-001", reviewSeq: 5 },
          { runId: "run-003", reviewSeq: 5 },
        ]),
      },
      reproduced: 2,
      misses: [],
    });
    expect(qualifies(recorded)).toBe(true);
    expect(await ledger.qualifications({ population })).toEqual([recorded]);
  });

  it("names the same case set whatever order the cases come in", async () => {
    const cases = await generatedEvals();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const options = { ledger: new MemoryLedger(), at: AT, by: "reviewer-one" };
    const forward = await qualify(itemNote, cases, swap, options);
    const backward = await qualify(itemNote, [...cases].reverse(), swap, options);
    expect(backward.cases).toEqual(forward.cases);
    expect(forward.by).toEqual({ kind: "person", name: "reviewer-one" });
  });

  it("names each field that differs from the accepted value", async () => {
    const cases = await generatedEvals();
    const step = noteStep(agentWording, (item) =>
      item.cents === 900 ? { ...item, cents: 901 } : { ...item },
    );
    // The same offer at every attempt, so the blocked run is suspended and goes to review with
    // its draft, rather than the fulfiller running out of steps.
    const offByOne = scriptedFulfiller({ name: "off_by_one", steps: [step, step, step] });
    const recorded = await qualify(itemNote, cases, offByOne, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
    });
    expect(recorded.reproduced).toBe(2);
    expect(recorded.misses).toEqual([{ runId: "run-002", reviewSeq: 5, fields: ["cents"] }]);
    expect(qualifies(recorded)).toBe(false);
  });

  it("compares free text by the checks rather than word for word", async () => {
    const cases = await generatedEvals();
    const reworded = scriptedFulfiller({
      name: "reworded",
      steps: [noteStep((label) => `${label}: available now.`)],
    });
    const options = { ledger: new MemoryLedger(), at: AT, by: CI };
    const exact = await qualify(itemNote, cases, reworded, options);
    expect(exact.misses.map((miss) => miss.fields)).toEqual([["note"], ["note"], ["note"]]);

    const free = await qualify(itemNote, cases, reworded, { ...options, free: ["note"] });
    expect(free.misses).toEqual([]);
  });

  it("reads the free fields the contract declares", async () => {
    const cases = await generatedEvals();
    const reworded = scriptedFulfiller({
      name: "reworded",
      steps: [noteStep((label) => `${label}: available now.`)],
    });
    const declared = defineContract({ ...itemNote, free: ["note"] });
    const recorded = await qualify(declared, cases, reworded, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
    });
    expect(recorded.misses).toEqual([]);
  });

  it("misses free text a check objects to, a flag included", async () => {
    const cases = await generatedEvals();
    const wordy = scriptedFulfiller({
      name: "wordy",
      steps: [noteStep((label) => `${label} is in stock and ships within the week.`)],
    });
    const recorded = await qualify(itemNote, cases, wordy, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
      free: ["note"],
    });
    expect(recorded.misses.map((miss) => miss.fields)).toEqual([["note"], ["note"], ["note"]]);
  });

  it("names the error when the fulfiller gives no values", async () => {
    const cases = await generatedEvals();
    const elsewhere = scriptedFulfiller<ItemInput>({
      name: "elsewhere",
      steps: [
        async (context) => {
          await context.lookup("find_item", { id: "item-999" });
          return { values: {} };
        },
      ],
    });
    const recorded = await qualify(itemNote, cases.slice(0, 1), elsewhere, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
    });
    expect(recorded.reproduced).toBe(0);
    expect(recorded.misses).toMatchObject([
      { runId: "run-001", fields: [], error: expect.stringMatching(/never called find_item/) },
    ]);
  });

  it("refuses a free field whose values are copied from a source, or that isn't a field", async () => {
    const cases = await generatedEvals();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const options = { ledger: new MemoryLedger(), at: AT, by: CI };
    await expect(qualify(itemNote, cases, swap, { ...options, free: ["cents"] })).rejects.toThrow(
      /copied from a source/,
    );
    await expect(qualify(itemNote, cases, swap, { ...options, free: ["memo"] })).rejects.toThrow(
      /neither a field/,
    );
    await expect(
      qualify(itemNote, cases, swap, { ...options, free: ["note.words"] }),
    ).rejects.toThrow(/neither a field/);
  });

  it("refuses cases of a later version, a case given twice, or no settled case", async () => {
    const cases = await generatedEvals();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const options = { ledger: new MemoryLedger(), at: AT, by: CI };
    const later = cases.map((labeled) => ({
      ...labeled,
      contract: { name: "item_note", version: 2 },
    }));
    await expect(qualify(itemNote, later, swap, options)).rejects.toThrow(
      /fills item_note version 2, not item_note version 1 or earlier/,
    );
    const other = cases.map((labeled) => ({
      ...labeled,
      contract: { name: "other_note", version: 1 },
    }));
    await expect(qualify(itemNote, other, swap, options)).rejects.toThrow(/fills other_note/);
    const [first] = cases;
    if (first === undefined) throw new Error("No case");
    await expect(qualify(itemNote, [first, first], swap, options)).rejects.toThrow(/twice/);
    const rejected = { ...first, acceptedValues: undefined, action: "reject" as const };
    const { acceptedValues: _, ...unsettled } = rejected;
    await expect(qualify(itemNote, [unsettled], swap, options)).rejects.toThrow(/No case/);
    expect(await options.ledger.qualifications()).toEqual([]);
  });

  it("qualifies on an earlier version's cases, a case it can't replay counting as a miss", async () => {
    const cases = await generatedEvals();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const next = defineContract({
      ...itemNote,
      version: 2,
      input: z.object({ itemId: z.string(), shelf: z.string().default("front") }),
    });
    const recorded = await qualify(next, cases, swap, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
    });
    expect(recorded).toMatchObject({
      contract: { name: "item_note", version: 2 },
      cases: { count: 3 },
      reproduced: 3,
      misses: [],
    });

    const strict = defineContract({
      ...itemNote,
      version: 2,
      input: z.object({ itemId: z.string(), shelf: z.string() }),
    });
    const missed = await qualify(strict, cases, swap, {
      ledger: new MemoryLedger(),
      at: AT,
      by: CI,
    });
    expect(missed.reproduced).toBe(0);
    expect(missed.misses).toEqual(
      cases.map(({ runId, reviewSeq }) => ({
        runId,
        reviewSeq,
        fields: [],
        error: expect.stringMatching(/^Its input doesn't parse under version 2: .*shelf/s),
      })),
    );
    expect(qualifies(missed)).toBe(false);
  });

  it("lets a swap fill the contract only while its latest replay missed nothing", async () => {
    const cases = await generatedEvals();
    const ledger = new MemoryLedger();
    let n = 0;
    const api = createLoop({
      ledger,
      contracts: [itemNote],
      now: () => "2026-03-03T09:00:00Z",
      newRunId: () => `swap-00${++n}`,
    });
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const fill = () => run(itemNote, { itemId: "item-001" }, swap, { api, swap: true });

    await expect(fill()).rejects.toMatchObject({ code: "unqualified" });
    await qualify(itemNote, cases, swap, { ledger, at: AT, by: CI });
    expect((await fill()).submit.result).toBe("review");
    // A later replay that misses, here on a case set the fulfiller gets wrong, withdraws it.
    const wrong = cases.map((labeled) => ({
      ...labeled,
      acceptedValues: { ...labeled.acceptedValues, cents: 1 },
    }));
    await qualify(itemNote, wrong, swap, { ledger, at: "2026-03-04T09:00:00Z", by: CI });
    await expect(fill()).rejects.toMatchObject({ code: "unqualified" });
  });
});

describe("qualify with free parts of a list", () => {
  const shelf = lookup({
    name: "get_shelf",
    description: "The items on one shelf.",
    input: z.object({ shelfId: z.string() }),
    output: z.object({ skus: z.array(z.string()) }),
    run: () => ({ skus: ["sku-001", "sku-002"] }),
  });
  const shelfNotes = defineContract({
    name: "shelf_notes",
    version: 1,
    source: import.meta.url,
    description: "A blurb for each item on a shelf.",
    input: z.object({ shelfId: z.string() }),
    lookups: [shelf],
    fields: {
      items: list({ sku: extracted(z.string()), blurb: derived(z.string()) }),
    },
    checks: [
      {
        id: "blurb_names_sku",
        severity: "flag",
        covers: ["items"],
        run: (v) =>
          v.items.flatMap((item, index) =>
            item.blurb.includes(item.sku)
              ? []
              : [{ path: `items.${index}.blurb`, message: "Name the item." }],
          ),
      },
    ],
  });
  type ShelfInput = z.output<typeof shelfNotes.input>;

  const blurbs = (wording: (sku: string) => string, skus?: string[]) =>
    scriptedFulfiller<ShelfInput>({
      name: "blurbs",
      config: { example: wording("sku"), skus: skus ?? null },
      steps: [
        async ({ input, lookup: call }) => {
          const { sourceId, result } = await call("get_shelf", { shelfId: input.shelfId });
          const shelved = (result as { skus: string[] }).skus;
          const found = skus ?? shelved;
          return {
            values: { items: found.map((sku) => ({ sku, blurb: wording(sku) })) },
            citations: Object.fromEntries([
              ["items", [{ source: sourceId }]],
              ...found.map((sku, i) => [
                `items.${i}.sku`,
                [{ source: sourceId, at: `skus.${shelved.indexOf(sku)}` }],
              ]),
            ]),
          };
        },
      ],
    });

  async function shelfCase(): Promise<LabeledCase> {
    const ledger = new MemoryLedger();
    const api = createLoop({
      ledger,
      contracts: [shelfNotes],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-shelf",
    });
    const filled = await run(
      shelfNotes,
      { shelfId: "shelf-001" },
      blurbs((sku) => `Fresh stock of ${sku}.`),
      { api },
    );
    await api.approve(filled.runId, {
      by: "reviewer-one",
      offerSeq: filled.attempts.at(-1)?.offerResult.offerSeq ?? 0,
    });
    const [labeled] = await ledger.cases();
    if (labeled === undefined) throw new Error("No case");
    return labeled;
  }

  const options = { ledger: new MemoryLedger(), at: AT, by: CI, free: ["items.blurb"] };

  it("holds every other part to its accepted value, item by item", async () => {
    const labeled = await shelfCase();
    const reworded = await qualify(
      shelfNotes,
      [labeled],
      blurbs((sku) => `${sku}, just in.`),
      options,
    );
    expect(reworded.misses).toEqual([]);

    const reordered = await qualify(
      shelfNotes,
      [labeled],
      blurbs((sku) => `${sku}, just in.`, ["sku-002", "sku-001"]),
      options,
    );
    expect(reordered.misses).toMatchObject([{ fields: ["items"] }]);
  });

  it("misses a free part a check objects to", async () => {
    const labeled = await shelfCase();
    const vague = await qualify(
      shelfNotes,
      [labeled],
      blurbs(() => "Just in."),
      options,
    );
    expect(vague.misses).toMatchObject([{ fields: ["items.blurb"] }]);
  });

  it("refuses an extracted part as free", async () => {
    const labeled = await shelfCase();
    await expect(
      qualify(shelfNotes, [labeled], blurbs(agentWording), { ...options, free: ["items.sku"] }),
    ).rejects.toThrow(/copied from a source/);
    await expect(
      qualify(shelfNotes, [labeled], blurbs(agentWording), { ...options, free: ["items"] }),
    ).rejects.toThrow(/copied from a source/);
  });
});

describe("qualify on a contract with a judgment", () => {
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

  async function judgedCases() {
    const ledger = new MemoryLedger();
    let n = 0;
    const api = createLoop({
      ledger,
      contracts: [friendlyNote],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => `run-00${++n}`,
      judgment: async () => ({ ok: true, answers: { friendly: true }, cached: false, costUsd: 0 }),
    });
    const agent = scriptedFulfiller({ name: "toy_agent", steps: [noteStep(agentWording)] });
    const filled = await run(friendlyNote, { itemId: "item-001" }, agent, { api });
    await api.approve(filled.runId, {
      by: "reviewer-one",
      offerSeq: filled.attempts.at(-1)?.offerResult.offerSeq ?? 0,
    });
    const recorded = new Map<string, Record<string, unknown>>();
    for (const event of await ledger.events(filled.runId)) {
      if (event.type === "judged" && event.result.ok) recorded.set(event.key, event.result.answers);
    }
    return { cases: [...(await ledger.cases())], recorded };
  }

  it("counts judged free text only with the judgment's recorded answers", async () => {
    const { cases, recorded } = await judgedCases();
    const swap = scriptedFulfiller({ name: "plain_note", steps: [noteStep(agentWording)] });
    const base = { ledger: new MemoryLedger(), at: AT, by: CI, free: ["note"] };

    const answered = await qualify(friendlyNote, cases, swap, {
      ...base,
      answers: (key) => recorded.get(key),
    });
    expect(answered.misses).toEqual([]);

    const unanswered = await qualify(friendlyNote, cases, swap, base);
    expect(unanswered.misses).toMatchObject([
      { fields: ["note"], error: expect.stringMatching(/judgment had no answers/) },
    ]);
  });
});
