import { defineContract, derived, extracted, lookup } from "stillpoint";
import { z } from "zod";

// A judged contract for testing the judgment backfill and serve's judgment wiring, apart from
// any example's judgment; the gifts are invented.
const GIFTS: Readonly<Record<string, { donorName: string; cents: number }>> = {
  "gift-001": { donorName: "Sample Donor", cents: 10_000 },
  "gift-002": { donorName: "Other Sample", cents: 25_000 },
};

const findGift = lookup({
  name: "find_gift",
  description: "One gift by id, with its donor.",
  input: z.object({ giftId: z.string() }),
  output: z.object({ donorName: z.string(), cents: z.number().int().positive() }),
  run: ({ giftId }) => {
    const gift = GIFTS[giftId];
    if (gift === undefined) throw new Error(`No gift "${giftId}".`);
    return gift;
  },
});

/** The toy without its judgment: a module exporting two contracts of one name can't be served. */
export const toyBase = {
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "A short thank-you note for one gift.",
  input: z.object({ giftId: z.string() }),
  lookups: [findGift],
  fields: {
    donorName: extracted(z.string().describe("The donor, from the gift.")),
    note: derived(z.string().describe("The note.")),
  },
  checks: [
    {
      id: "note_names_donor",
      severity: "blocker",
      covers: ["donorName", "note"],
      run: (values: { donorName: string; note: string }) =>
        values.note.includes(values.donorName)
          ? []
          : [{ path: "note", message: "The note doesn't name the donor" }],
    },
  ],
} as const;

export const contract = defineContract({
  ...toyBase,
  judgment: {
    model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    questions: {
      warm: { ask: "Does the note read as warm?", covers: ["note"], answer: z.boolean() },
      register: {
        ask: "How formal is the note?",
        covers: ["note"],
        answer: z.enum(["formal", "plain", "casual"]),
      },
    },
    judge: (answers) =>
      answers.warm
        ? []
        : [{ severity: "flag", questions: ["warm"], path: "note", message: "The note reads cold" }],
  },
});
