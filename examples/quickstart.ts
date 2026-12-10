import { randomUUID } from "node:crypto";
import { createLoop, defineContract, defineFulfiller, derived, lookup, run } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { z } from "zod";

// What the step reads, served as a lookup: every call is recorded, so a value can cite it.
const order = z.object({ chargedCents: z.number().int(), refundedCents: z.number().int() });
const getOrder = lookup({
  name: "get_order",
  description: "One order: what was charged, and what was refunded already.",
  input: z.object({ orderId: z.string() }),
  output: order,
  run: () => ({ chargedCents: 12000, refundedCents: 2000 }),
});

// The contract: what a finished refund holds, and a rule code checks before anyone looks.
export const refund = defineContract({
  name: "refund",
  version: 1,
  source: import.meta.url,
  description: "The amount to refund on one order.",
  input: z.object({ orderId: z.string() }),
  lookups: [getOrder],
  fields: { refundCents: derived(z.number().int().positive()) },
  checks: [
    {
      id: "not_more_than_left",
      severity: "blocker",
      covers: ["refundCents"],
      run: (v, context) => {
        const found = context.recorded("get_order").at(-1)?.result;
        const left = found === undefined ? 0 : found.chargedCents - found.refundedCents;
        return v.refundCents <= left ? [] : [{ path: "refundCents", message: `${left} is left` }];
      },
    },
  ],
});

// Your existing step, wrapped: a model call, plain code, anything async.
const refundStep = defineFulfiller({
  name: "refund_step",
  version: 1,
  source: import.meta.url,
  config: { model: "your-model" },
  fulfill: async ({ input, lookup }) => {
    const { sourceId, result } = await lookup("get_order", input);
    const { chargedCents, refundedCents } = order.parse(result);
    const values = { refundCents: chargedCents - refundedCents };
    return { values, citations: { refundCents: [{ source: sourceId }] } };
  },
});

// Run as a script, it fills one refund; `stillpoint serve` imports it for the contract alone.
if (import.meta.main) {
  const ledger = SqliteLedger.open("runs.db");
  const api = createLoop({
    ledger,
    contracts: [refund],
    now: () => new Date().toISOString(),
    newRunId: randomUUID,
  });
  const filled = await run(refund, { orderId: "order-001" }, refundStep, { api });
  console.log(filled.runId, filled.submit.result);
}
