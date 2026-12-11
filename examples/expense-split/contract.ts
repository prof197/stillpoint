import { type CheckContext, defineContract, derived } from "stillpoint";
import { z } from "zod";
import type { Trip } from "./data.ts";
import { getExpenses } from "./lookups.ts";
import { expectedBalances, paidAndShare, sumOf, unsettled } from "./split.ts";

const input = z.object({
  tripId: z.string().min(1).describe("The trip to settle, such as trip-001."),
});

/** The receipts recorded for the run's own trip; the latest call wins if there are several. */
function recordedTrip(
  context: CheckContext<z.output<typeof input>, readonly [typeof getExpenses]>,
): Trip | undefined {
  return context
    .recorded("get_expenses")
    .filter((call) => call.args.tripId === context.input.tripId)
    .at(-1)?.result;
}

export const contract = defineContract({
  name: "expense_split",
  version: 2,
  source: import.meta.url,
  description: "Who pays whom, and how much, to settle a group trip's shared receipts.",
  input,
  lookups: [getExpenses],
  fields: {
    balances: derived(
      z
        .record(z.string().min(1), z.number().int())
        .describe(
          "Each person on the trip by id, with their balance in cents: what they paid minus " +
            "their share. Positive if they are owed, negative if they owe.",
        ),
    ),
    transfers: derived(
      z
        .array(
          z.object({
            from: z.string().min(1).describe("The person who pays."),
            to: z.string().min(1).describe("The person who is paid."),
            cents: z.number().int().positive(),
          }),
        )
        .describe("The payments that bring every balance to zero."),
    ),
  },
  // Many sets of transfers settle the same balances, so replay holds them to the checks, not to
  // the accepted set.
  free: ["transfers"],
  checks: [
    {
      // Runs before the gate: once every balance matches the receipts, the sum is zero by
      // construction, so this check could never fire after it.
      id: "balances_sum_to_zero",
      description: "The balances add up to zero: what was paid equals what was shared.",
      severity: "blocker",
      covers: ["balances"],
      run: (v) => {
        const sum = sumOf(v.balances);
        return sum === 0 ? [] : [{ path: "balances", message: `Balances sum to ${sum}, not 0.` }];
      },
    },
    {
      id: "balance_is_paid_minus_share",
      description: "Each person's balance is what they paid minus their share of the receipts.",
      severity: "blocker",
      covers: ["balances"],
      gate: true,
      run: (v, context) => {
        const trip = recordedTrip(context);
        if (trip === undefined) {
          return [
            {
              path: "balances",
              message: `No receipts were looked up for ${context.input.tripId}; call get_expenses.`,
            },
          ];
        }
        const expected = expectedBalances(trip);
        const totals = paidAndShare(trip);
        const findings = [];
        for (const [person, cents] of Object.entries(expected)) {
          const { paid = 0, share = 0 } = totals.get(person) ?? {};
          if (!Object.hasOwn(v.balances, person)) {
            findings.push({
              path: `balances.${person}`,
              message: `${person} is on the trip and needs a balance: ${cents}.`,
            });
          } else if (v.balances[person] !== cents) {
            findings.push({
              path: `balances.${person}`,
              message: `Should be ${cents}: paid ${paid} minus a share of ${share}.`,
            });
          }
        }
        for (const person of Object.keys(v.balances)) {
          if (!Object.hasOwn(expected, person)) {
            findings.push({ path: `balances.${person}`, message: `${person} isn't on the trip.` });
          }
        }
        return findings;
      },
    },
    {
      // Reads balances as well, but only runs once the gate has found every balance right.
      id: "transfers_settle_everyone",
      description: "Paying every transfer brings every balance to zero.",
      severity: "blocker",
      covers: ["transfers"],
      run: (v) =>
        unsettled(v.balances, v.transfers).map(({ person, cents }) => ({
          path: "transfers",
          message:
            cents > 0
              ? `After these transfers ${person} is still owed ${cents}.`
              : `After these transfers ${person} still owes ${-cents}.`,
        })),
    },
    {
      id: "minimal_transfers",
      description: "No more transfers than people minus one, which always suffices.",
      severity: "flag",
      covers: ["transfers"],
      run: (v) => {
        const most = Object.keys(v.balances).length - 1;
        return v.transfers.length > most
          ? [
              {
                path: "transfers",
                message: `${v.transfers.length} transfers, more than people minus one (${most}).`,
              },
            ]
          : [];
      },
    },
  ],
});
