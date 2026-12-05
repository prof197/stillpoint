import { createLoop, defineFulfiller, type FulfillContext, MemoryLedger, run } from "stillpoint";
import { contract } from "./contract.ts";
import { tripSchema } from "./data.ts";
import { expectedBalances } from "./split.ts";

// Plain code fills the expense split, with no model: the receipts determine every value.
export const splitter = defineFulfiller({
  name: "plain_splitter",
  version: 1,
  source: import.meta.url,
  config: { transfers: "largest debtor pays largest creditor" },
  fulfill: async ({ input, lookup }: FulfillContext<{ tripId: string }>) => {
    const { sourceId, result } = await lookup("get_expenses", { tripId: input.tripId });
    const balances = expectedBalances(tripSchema.parse(result));
    const cite = [{ source: sourceId }];
    return {
      values: { balances, transfers: settleUp(balances) },
      citations: { balances: cite, transfers: cite },
    };
  },
});

/** Fills one trip's split and has a person approve it, as every run waits for one at first. */
export async function splitTrip(tripId: string) {
  const api = createLoop({
    ledger: new MemoryLedger(),
    contracts: [contract],
    now: () => "2026-06-01T09:00:00Z",
    newRunId: () => `run-${tripId}`,
  });
  const filled = await run(contract, { tripId }, splitter, { api });
  const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
  const approved = await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  return { submitted: filled.submit, approved };
}

/** At most one transfer fewer than the people with a balance: each one settles someone. */
function settleUp(balances: Readonly<Record<string, number>>) {
  const left = Object.entries(balances).filter(([, cents]) => cents !== 0);
  // A type, not the Transfer interface: offer values must be JSON, and an interface could be
  // extended with anything.
  const transfers: { from: string; to: string; cents: number }[] = [];
  for (;;) {
    left.sort(([, a], [, b]) => a - b);
    const debtor = left[0];
    const creditor = left.at(-1);
    if (debtor === undefined || creditor === undefined || debtor[1] >= 0) return transfers;
    const cents = Math.min(-debtor[1], creditor[1]);
    transfers.push({ from: debtor[0], to: creditor[0], cents });
    debtor[1] += cents;
    creditor[1] -= cents;
    for (let i = left.length - 1; i >= 0; i--) if (left[i]?.[1] === 0) left.splice(i, 1);
  }
}
