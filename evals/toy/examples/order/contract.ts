import { defineContract, derived, extracted, lookup } from "stillpoint";
import { z } from "zod";

// A two-field contract for testing the evals themselves; the orders are invented.
const ORDERS: Readonly<Record<string, { ordered: number; unitCents: number; inStock: number }>> = {
  "order-001": { ordered: 3, unitCents: 250, inStock: 10 },
  "order-002": { ordered: 2, unitCents: 40_000, inStock: 5 },
  "order-003": { ordered: 12, unitCents: 100, inStock: 8 },
  "order-004": { ordered: 1, unitCents: 9_900, inStock: 1 },
};

export const LARGE_ORDER_CENTS = 50_000;

const getOrder = lookup({
  name: "get_order",
  description: "One order by id, with its unit price and the stock on hand.",
  input: z.object({ orderId: z.string() }),
  output: z.object({
    ordered: z.number().int().positive(),
    unitCents: z.number().int().positive(),
    inStock: z.number().int().nonnegative(),
  }),
  run: ({ orderId }) => {
    const order = ORDERS[orderId];
    if (order === undefined) throw new Error(`No order "${orderId}".`);
    return order;
  },
});

export const contract = defineContract({
  name: "toy_order",
  version: 1,
  source: import.meta.url,
  description: "How many units of one order to ship, and what they cost.",
  input: z.object({ orderId: z.string() }),
  lookups: [getOrder],
  fields: {
    quantity: extracted(z.number().int().positive().describe("Units ordered, from the order.")),
    totalCents: derived(z.number().int().nonnegative().describe("Quantity times unit price.")),
  },
  checks: [
    {
      id: "quantity_in_stock",
      severity: "blocker",
      gate: true,
      covers: ["quantity"],
      run: (values, context) =>
        context
          .recorded("get_order")
          .filter(({ result }) => values.quantity > result.inStock)
          .map(({ result }) => ({ path: "quantity", message: `Only ${result.inStock} in stock` })),
    },
    {
      id: "total_is_quantity_times_price",
      severity: "blocker",
      // Quantity is covered too: the gate above bounds it but doesn't fix it.
      covers: ["quantity", "totalCents"],
      run: (values, context) =>
        context
          .recorded("get_order")
          .filter(({ result }) => values.totalCents !== values.quantity * result.unitCents)
          .map(({ result }) => ({
            path: "totalCents",
            message: `Should be ${values.quantity * result.unitCents}`,
          })),
    },
    {
      id: "large_order",
      severity: "flag",
      covers: ["totalCents"],
      run: (values) =>
        values.totalCents > LARGE_ORDER_CENTS
          ? [{ path: "totalCents", message: "A large order; have someone confirm it" }]
          : [],
    },
  ],
});
