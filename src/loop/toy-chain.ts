import { z } from "zod";
import { defineContract, derived, hashJson, lookup } from "../contract/index.ts";
import type { MemoryLedger, Rung } from "../ledger/index.ts";

// A chain of toy contracts for the loop's tests: parts fan into a total without waiting, and a
// notice waits for the total to settle. Each part's amount is looked up, so its offers cite a
// recorded source like any run's.

export const PART_AMOUNTS: Readonly<Record<string, number>> = {
  "part-001": 300,
  "part-002": 400,
  "part-003": 1000,
};

const getPart = lookup({
  name: "get_part",
  description: "One part's amount in cents.",
  input: z.object({ partId: z.string().min(1) }),
  output: z.object({ amount: z.number().int() }),
  run: ({ partId }) => ({ amount: PART_AMOUNTS[partId] ?? 0 }),
});

/** One part: its amount, a blocker unless it's positive, a flag unless it's the looked-up one. */
export const part = defineContract({
  name: "toy_part",
  version: 1,
  source: import.meta.url,
  description: "One part's amount and a memo.",
  input: z.object({ partId: z.string().min(1) }),
  lookups: [getPart],
  fields: {
    amount: derived(z.number().int()),
    memo: derived(z.string()),
  },
  checks: [
    {
      id: "amount_is_positive",
      severity: "blocker",
      covers: ["amount"],
      run: (v) => (v.amount > 0 ? [] : [{ path: "amount", message: "Not positive" }]),
    },
    {
      id: "amount_matches_part",
      severity: "flag",
      covers: ["amount"],
      run: (v, context) => {
        const looked = context.recorded("get_part").at(-1)?.result.amount;
        return v.amount === looked ? [] : [{ path: "amount", message: `Not ${looked}` }];
      },
    },
  ],
});

/** The sum of the parts named, which reads only each part's amount. */
export const total = defineContract({
  name: "toy_total",
  version: 1,
  source: import.meta.url,
  description: "The sum of several parts.",
  input: z.object({
    label: z.string().optional(),
    parts: z.array(z.object({ amount: z.number().int() })).min(1),
  }),
  dependsOn: { parts: { contract: "toy_part", fields: ["amount"], many: true } },
  fields: { total: derived(z.number().int()) },
  checks: [
    {
      id: "total_is_sum",
      severity: "blocker",
      covers: ["total"],
      run: (v, context) => {
        const sum = context.input.parts.reduce((s, p) => s + p.amount, 0);
        return v.total === sum ? [] : [{ path: "total", message: `Not the sum, ${sum}` }];
      },
    },
  ],
});

/** A notice of a settled total: it waits for the total to settle before it starts. */
export const notice = defineContract({
  name: "toy_notice",
  version: 1,
  source: import.meta.url,
  description: "A notice naming a settled total.",
  input: z.object({ summed: z.object({ total: z.number().int() }) }),
  dependsOn: {
    summed: { contract: "toy_total", fields: ["total"], requirePriorSettlement: true },
  },
  fields: { text: derived(z.string()) },
  checks: [
    {
      id: "text_names_total",
      severity: "blocker",
      covers: ["text"],
      run: (v, context) =>
        v.text.includes(String(context.input.summed.total))
          ? []
          : [{ path: "text", message: "Name the total" }],
    },
  ],
});

export const TOY_CHAIN = [part, total, notice] as const;

/** A part's offer of the given amount, citing its lookup. */
export function partOffer(amount: number, memo = "synthetic") {
  const cite = [{ source: "get_part-1" }];
  return { values: { amount, memo }, citations: { amount: cite, memo: cite } };
}

/** A total's offer, citing every part it sums. */
export function totalOffer(value: number, parts: number) {
  return {
    values: { total: value },
    citations: {
      total: Array.from({ length: parts }, (_, i) => ({ source: `upstream-parts-${i + 1}` })),
    },
  };
}

/** A notice's offer, citing the total. */
export function noticeOffer(text: string) {
  return { values: { text }, citations: { text: [{ source: "upstream-summed-1" }] } };
}

/** Moves a population to a rung by a person's recorded decision. */
export async function setRung(ledger: MemoryLedger, population: string, to: Rung): Promise<void> {
  const from = await ledger.rungOf(population);
  if (from === to) return;
  const content = { population, note: "synthetic" };
  await ledger.decide({
    type: "decided",
    population,
    at: "2026-03-01T08:00:00Z",
    by: { kind: "person", name: "reviewer-one" },
    action: to === "auto" ? "promote" : "demote",
    from,
    to,
    reason: "The synthetic case says so.",
    case: { hash: hashJson(content), content },
  });
}
