import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, lookup } from "./index.ts";

const getExpenses = lookup({
  name: "get_expenses",
  description: "Every receipt for one trip.",
  input: z.object({ tripId: z.string() }),
  output: z.array(
    z.object({ payer: z.string(), cents: z.number().int(), sharedBy: z.array(z.string()) }),
  ),
  run: () => [],
});

const fields = {
  balances: derived(z.record(z.string(), z.number().int())),
  transfers: derived(
    z.array(z.object({ from: z.string(), to: z.string(), cents: z.number().int().positive() })),
  ),
};

describe("defineContract types", () => {
  it("types each check's values and context from the fields, input and lookups", () => {
    defineContract({
      name: "expense_split",
      version: 1,
      source: import.meta.url,
      description: "Who pays whom to settle a group trip.",
      input: z.object({ tripId: z.string() }),
      lookups: [getExpenses],
      fields,
      checks: [
        {
          id: "balance_is_paid_minus_share",
          severity: "blocker",
          covers: ["balances"],
          gate: true,
          run: (values, context) => {
            expectTypeOf(values.balances).toEqualTypeOf<Record<string, number>>();
            expectTypeOf(context.input).toEqualTypeOf<{ tripId: string }>();
            expectTypeOf(context.startedAt).toEqualTypeOf<string>();
            const [call] = context.recorded("get_expenses");
            expectTypeOf(call?.args).toEqualTypeOf<{ tripId: string } | undefined>();
            expectTypeOf(call?.result).toEqualTypeOf<
              { payer: string; cents: number; sharedBy: string[] }[] | undefined
            >();
            return Object.keys(values.balances).map((person) => ({
              path: `balances.${person}`,
              message: "Should be 0",
            }));
          },
        },
      ],
    });
  });

  it("refuses a covers entry that isn't a field", () => {
    expect(() =>
      defineContract({
        name: "toy",
        version: 1,
        source: import.meta.url,
        description: "Toy.",
        input: z.object({}),
        fields,
        checks: [
          {
            id: "typo",
            severity: "flag",
            // @ts-expect-error: "balance" is not a field
            covers: ["balance"],
            run: () => [],
          },
        ],
      }),
    ).toThrow();
  });

  it("refuses gate on anything but a blocker", () => {
    expect(() =>
      defineContract({
        name: "toy",
        version: 1,
        source: import.meta.url,
        description: "Toy.",
        input: z.object({}),
        fields,
        checks: [
          // @ts-expect-error: only a blocker can gate
          { id: "gated_flag", severity: "flag", gate: true, covers: ["transfers"], run: () => [] },
        ],
      }),
    ).toThrow();
  });

  it("refuses a recorded lookup the contract doesn't serve", () => {
    defineContract({
      name: "toy",
      version: 1,
      source: import.meta.url,
      description: "Toy.",
      input: z.object({}),
      lookups: [getExpenses],
      fields,
      checks: [
        {
          id: "reads_unknown",
          severity: "info",
          covers: ["balances"],
          run: (_values, context) => {
            // @ts-expect-error: no such lookup
            context.recorded("get_receipts");
            return [];
          },
        },
      ],
    });
  });

  it("types free fields as the contract's fields or its lists' parts", () => {
    const toy = {
      name: "toy",
      version: 1,
      source: import.meta.url,
      description: "Toy.",
      input: z.object({}),
      fields,
      checks: [],
    } as const;
    defineContract({ ...toy, free: ["transfers"] });
    // @ts-expect-error: "transfer" is not a field
    expect(() => defineContract({ ...toy, free: ["transfer"] })).toThrow(/neither a field/);
  });
});
