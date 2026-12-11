import { defineContract, lookup } from "stillpoint";
import { z } from "zod";
import { Client, db, Proposal } from "./db.ts";

// Your schema, unchanged: what a finished invoice holds.
export const Invoice = z.object({
  taxCents: z.number().int(),
  totalCents: z.number().int(),
});

export const contract = defineContract({
  name: "draft_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal, with tax added unless the proposal includes it.",
  input: z.string().describe("The proposal's id."),
  // Your reads, declared once, so every call and result is recorded and a value can cite one.
  lookups: {
    proposal: lookup(z.string(), Proposal, db.proposal, "One proposal, by id."),
    client: lookup(z.string(), Client, db.client, "One client's billing terms, by id."),
  },
  fields: Invoice,
  // Your check, reading what the run recorded rather than calling the database again.
  checks: ({ flag }) => ({
    taxIncluded: flag(["taxCents"], ({ values, recorded }) => {
      if (recorded.client[0]?.taxIncluded && values.taxCents > 0) return "Tax already in proposal";
      return undefined;
    }),
  }),
});
