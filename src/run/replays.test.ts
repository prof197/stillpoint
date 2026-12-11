import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import {
  type LabeledCase,
  MemoryLedger,
  populationKey,
  replayPopulationKey,
} from "../ledger/index.ts";
import { createLoop, type OfferInput } from "../loop/index.ts";
import {
  type FulfillContext,
  judgeReplay,
  previewReplay,
  replayCases,
  replaysAwaiting,
  run,
  type ScriptStep,
  scriptedFulfiller,
} from "./index.ts";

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

const fields = {
  label: extracted(z.string()),
  cents: extracted(z.number().int()),
  note: derived(z.string()),
};

const itemNote = defineContract({
  name: "item_note",
  version: 1,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string() }),
  lookups: [findItem],
  fields,
  checks: [
    {
      id: "note_names_label",
      severity: "blocker",
      covers: ["label", "note"],
      run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
    },
  ],
});

/** Version 2 reads the input with a shelf it must have, which item-003's case lacks. */
const itemNoteV2 = defineContract({
  name: "item_note",
  version: 2,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string(), shelf: z.string().default("front") }),
  lookups: [findItem],
  fields,
  checks: [
    {
      id: "note_names_label",
      severity: "blocker",
      covers: ["label", "note"],
      run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
    },
  ],
});

type ItemInput = { readonly itemId: string };

function noteStep(
  wording: (label: string) => string,
  change: (item: { label: string; cents: number }) => Record<string, unknown> = (i) => i,
): ScriptStep<ItemInput> {
  return async ({ input, lookup: call }: FulfillContext<ItemInput>): Promise<OfferInput> => {
    const { sourceId, result } = await call("find_item", { id: input.itemId });
    const item = result as { label: string; cents: number };
    return {
      values: { label: item.label, cents: item.cents, note: wording(item.label), ...change(item) },
      citations: {
        label: [{ source: sourceId, at: "label" }],
        cents: [{ source: sourceId, at: "cents" }],
        note: [{ source: sourceId }],
      },
    };
  };
}

const agentWording = (label: string) => `${label} is in stock.`;
const AT = "2026-03-05T09:00:00Z";
const CI = { kind: "automated", name: "ci" } as const;

/**
 * Captured cases in the ledger they'll be replayed into: an agent fills each item live under
 * version 1 and a person approves it, except the item named to reject.
 */
async function captured(
  ledger: MemoryLedger,
  options: { readonly reject?: string } = {},
): Promise<LabeledCase[]> {
  // Each item's run starts on a day of its own, so a replay's start shows which case it fills.
  let day = 0;
  const api = createLoop({
    ledger,
    contracts: [itemNote],
    now: () => `2026-03-0${day}T09:00:00Z`,
    newRunId: () => `run-00${day + 1}`,
  });
  const agent = scriptedFulfiller({ name: "toy_agent", steps: [noteStep(agentWording)] });
  for (const itemId of catalog.keys()) {
    day += 1;
    const filled = await run(itemNote, { itemId }, agent, { api });
    if (itemId === options.reject) {
      await api.reject(filled.runId, { by: "reviewer-one", reason: "Wrong catalog." });
      continue;
    }
    const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
    await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  }
  return [...(await ledger.cases())];
}

const swap = scriptedFulfiller<ItemInput>({ name: "plain_note", steps: [noteStep(agentWording)] });

describe("replayCases", () => {
  it("records each replay under the fulfiller's replay population, marked with its case", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger, { reject: "item-002" });
    const pass = await replayCases(itemNoteV2, cases, swap, {
      ledger,
      at: AT,
      by: CI,
      label: "nightly",
    });

    const population = replayPopulationKey({
      contract: { name: "item_note", version: 2 },
      fulfiller: swap.identity,
      label: "nightly",
    });
    expect(population).toBe(
      `${populationKey({ contract: { name: "item_note", version: 2 }, fulfiller: swap.identity, label: "nightly" })} replay`,
    );
    // The rejected case has no accepted values to replay against, so it isn't tried.
    expect(pass.record).toEqual({
      type: "replayed",
      seq: 1,
      population,
      at: AT,
      by: CI,
      contract: { name: "item_note", version: 2 },
      fulfiller: swap.identity,
      runs: [
        { runId: "replay-run-002-5", of: { runId: "run-002", reviewSeq: 5, version: 1 } },
        { runId: "replay-run-004-5", of: { runId: "run-004", reviewSeq: 5, version: 1 } },
      ],
      notReplayable: [],
    });
    expect(await ledger.replayRecords({ population })).toEqual([pass.record]);

    const starts = await ledger.runs({ population });
    expect(starts).toMatchObject([
      {
        runId: "replay-run-002-5",
        at: "2026-03-01T09:00:00Z",
        contract: { name: "item_note", version: 2 },
        label: "nightly",
        fulfiller: swap.identity,
        input: { itemId: "item-001" },
        replayOf: { runId: "run-002", reviewSeq: 5, version: 1 },
      },
      { runId: "replay-run-004-5", at: "2026-03-03T09:00:00Z" },
    ]);
    // A replay is never reviewed, so it never becomes a case.
    expect(await ledger.cases()).toEqual(cases);
    const events = await ledger.events("replay-run-002-5");
    expect(events.map((event) => event.type)).toEqual([
      "run_started",
      "lookup_called",
      "offer_made",
      "submitted",
      "replay_scored",
    ]);
    expect(events.every((event) => event.runId === "replay-run-002-5")).toBe(true);
  });

  it("records a case it can't replay only in the pass's record, with why", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const strict = defineContract({
      ...itemNoteV2,
      input: z.object({ itemId: z.string(), shelf: z.string() }),
    });
    const pass = await replayCases(strict, cases, swap, { ledger, at: AT, by: "reviewer-one" });
    expect(pass.runs).toEqual([]);
    expect(pass.record.by).toEqual({ kind: "person", name: "reviewer-one" });
    expect(pass.record.notReplayable).toEqual(
      cases.map(({ runId, reviewSeq }) => ({
        runId,
        reviewSeq,
        version: 1,
        reason: expect.stringMatching(/^Its input doesn't parse under version 2: .*shelf/s),
      })),
    );
    expect(await ledger.runs({ population: pass.record.population })).toEqual([]);
  });

  it("gives every pass runs of its own", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const first = await replayCases(itemNoteV2, cases, swap, { ledger, at: AT, by: CI });
    const again = await replayCases(itemNoteV2, cases, swap, { ledger, at: AT, by: CI });
    const other = scriptedFulfiller<ItemInput>({ name: "other", steps: [noteStep(agentWording)] });
    const elsewhere = await replayCases(itemNoteV2, cases, other, { ledger, at: AT, by: CI });

    expect(first.runs.map((r) => r.runId)).toEqual([
      "replay-run-002-5",
      "replay-run-003-5",
      "replay-run-004-5",
    ]);
    expect(again.runs.map((r) => r.runId)).toEqual([
      "replay-run-002-5-2",
      "replay-run-003-5-2",
      "replay-run-004-5-2",
    ]);
    expect(elsewhere.runs.map((r) => r.runId)).toEqual([
      "replay-run-002-5-3",
      "replay-run-003-5-3",
      "replay-run-004-5-3",
    ]);
    expect(again.record.seq).toBe(2);
    expect(elsewhere.record.seq).toBe(1);
  });

  it("refuses cases of a later version, a case given twice, or no settled case", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const options = { ledger, at: AT, by: CI };
    const later = cases.map((labeled) => ({
      ...labeled,
      contract: { name: "item_note", version: 3 },
    }));
    await expect(replayCases(itemNoteV2, later, swap, options)).rejects.toThrow(
      /fills item_note version 3, not item_note version 2 or earlier/,
    );
    const [first] = cases;
    if (first === undefined) throw new Error("No case");
    await expect(replayCases(itemNoteV2, [first, first], swap, options)).rejects.toThrow(/twice/);
    const { acceptedValues: _, ...unsettled } = { ...first, action: "reject" as const };
    await expect(replayCases(itemNoteV2, [unsettled], swap, options)).rejects.toThrow(/No case/);
    expect(await ledger.replayRecords()).toEqual([]);
  });
});

/** Version 3 holds the note to its checks rather than its words, and flags a long one. */
const itemNoteV3 = defineContract({
  name: "item_note",
  version: 3,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string() }),
  lookups: [findItem],
  fields,
  free: ["note"],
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

/** Version 4 adds a tone the cases, captured under version 1, never had a value for. */
const itemNoteV4 = defineContract({
  name: "item_note",
  version: 4,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string() }),
  lookups: [findItem],
  fields: { ...fields, tone: derived(z.enum(["plain", "warm"])) },
  checks: [
    {
      id: "note_names_label",
      severity: "blocker",
      covers: ["label", "note"],
      run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
    },
  ],
});

describe("previewReplay", () => {
  it("works a pass out offline for a dry run, recording nothing", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger, { reject: "item-002" });
    const runs = await ledger.runs();
    const offByOne = noteStep(agentWording, (item) => (item.cents === 500 ? { cents: 501 } : {}));
    const fulfiller = scriptedFulfiller<ItemInput>({ name: "off_by_one", steps: [offByOne] });
    const preview = await previewReplay(itemNoteV2, cases, fulfiller, { label: "nightly" });

    expect(preview.population).toBe(
      replayPopulationKey({
        contract: { name: "item_note", version: 2 },
        fulfiller: fulfiller.identity,
        label: "nightly",
      }),
    );
    expect(preview.notReplayable).toEqual([]);
    expect(preview.runs.map(({ of, scores }) => [of.runId, scores?.[1]])).toEqual([
      ["run-002", { field: "cents", outcome: "matched" }],
      ["run-004", { field: "cents", outcome: "differed", accepted: 500 }],
    ]);
    expect(await ledger.runs()).toEqual(runs);
    expect(await ledger.replayRecords()).toEqual([]);
  });
});

describe("replayCases scoring", () => {
  it("scores every field matched, or differed with the accepted value, as the replay reviewer", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const offByOne = noteStep(agentWording, (item) => (item.cents === 900 ? { cents: 901 } : {}));
    const fulfiller = scriptedFulfiller<ItemInput>({ name: "off_by_one", steps: [offByOne] });
    const pass = await replayCases(itemNoteV2, cases, fulfiller, { ledger, at: AT, by: CI });

    expect(pass.runs.map((replayed) => replayed.scored)).toMatchObject([
      {
        type: "replay_scored",
        at: AT,
        by: { kind: "automated", name: "replay" },
        offerSeq: 3,
        fields: [
          { field: "label", outcome: "matched" },
          { field: "cents", outcome: "matched" },
          { field: "note", outcome: "matched" },
        ],
      },
      {
        fields: [
          { field: "label", outcome: "matched" },
          { field: "cents", outcome: "differed", accepted: 900 },
          { field: "note", outcome: "matched" },
        ],
      },
      { fields: [{ outcome: "matched" }, { outcome: "matched" }, { outcome: "matched" }] },
    ]);
    const stored = await ledger.events(pass.runs[1]?.runId ?? "");
    expect(stored.at(-1)).toEqual(pass.runs[1]?.scored);
    // With nothing new in any replay, no one need look at them.
    expect(await replaysAwaiting(ledger)).toEqual([]);
  });

  it("holds the contract's free fields to its checks, not word for word", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const reworded = scriptedFulfiller<ItemInput>({
      name: "reworded",
      steps: [noteStep((label) => `${label}: available now.`)],
    });
    const wordy = scriptedFulfiller<ItemInput>({
      name: "wordy",
      steps: [noteStep((label) => `${label} is in stock and ships within the week.`)],
    });
    const scoresOf = async (fulfiller: typeof reworded) =>
      (await replayCases(itemNoteV3, cases, fulfiller, { ledger, at: AT, by: CI })).runs.map(
        (replayed) => replayed.scored?.fields.find((score) => score.field === "note"),
      );

    expect(await scoresOf(reworded)).toEqual([
      { field: "note", outcome: "matched" },
      { field: "note", outcome: "matched" },
      { field: "note", outcome: "matched" },
    ]);
    // The flag stands at the note, so it isn't reproduced however close its words.
    expect(await scoresOf(wordy)).toEqual(
      cases.map((labeled) => ({
        field: "note",
        outcome: "differed",
        accepted: labeled.acceptedValues?.note,
      })),
    );
  });

  it("scores nothing when the replay never offered", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const broken = scriptedFulfiller<ItemInput>({
      name: "broken",
      steps: [
        () => {
          throw new Error("The model timed out");
        },
      ],
    });
    const pass = await replayCases(itemNoteV2, cases, broken, { ledger, at: AT, by: CI });
    expect(pass.runs).toHaveLength(3);
    expect(pass.runs.map((replayed) => replayed.scored)).toEqual([undefined, undefined, undefined]);
    expect(pass.runs[0]?.replay.error).toBe("The model timed out");
  });

  it("sends a field no case had a value for to a person, who judges only those fields", async () => {
    const ledger = new MemoryLedger();
    const cases = await captured(ledger);
    const toned = scriptedFulfiller<ItemInput>({
      name: "toned",
      steps: [noteStep(agentWording, (item) => (item.cents > 1000 ? { tone: "warm" } : {}))],
    });
    const pass = await replayCases(itemNoteV4, cases, toned, { ledger, at: AT, by: CI });
    const [first, second] = pass.runs;
    expect(first?.scored?.fields.at(-1)).toEqual({ field: "tone", outcome: "new" });
    // A field neither the case nor the replay gives has nothing to judge, though it's missing.
    expect(second?.scored?.fields.at(-1)).toEqual({ field: "tone", outcome: "matched" });

    const runId = first?.runId ?? "";
    expect(await replaysAwaiting(ledger)).toEqual([
      {
        runId,
        population: pass.record.population,
        of: { runId: "run-002", reviewSeq: 5, version: 1 },
        offerSeq: 3,
        fields: [{ field: "tone", value: "warm" }],
      },
    ]);
    expect(await replaysAwaiting(ledger, { population: "elsewhere" })).toEqual([]);

    const judge = (right: string[], wrong: string[]) =>
      judgeReplay(ledger, runId, { by: "reviewer-one", at: AT, right, wrong });
    await expect(judge([], [])).rejects.toThrow(/not judged: tone/);
    await expect(judge(["tone", "cents"], [])).rejects.toThrow(/already scored: cents/);
    await expect(judge(["tone"], ["tone"])).rejects.toThrow(/both right and wrong: tone/);
    await expect(
      judgeReplay(ledger, second?.runId ?? "", {
        by: "reviewer-one",
        at: AT,
        right: [],
        wrong: [],
      }),
    ).rejects.toThrow(/no new field/);
    await expect(
      judgeReplay(ledger, "run-002", { by: "reviewer-one", at: AT, right: [], wrong: [] }),
    ).rejects.toThrow(/isn't a replay/);

    const judged = await judge([], ["tone"]);
    expect(judged).toMatchObject({
      type: "replay_scored",
      by: { kind: "person", name: "reviewer-one" },
      offerSeq: 3,
      fields: [{ field: "tone", outcome: "wrong" }],
    });
    expect(await replaysAwaiting(ledger)).toEqual([]);
  });
});
