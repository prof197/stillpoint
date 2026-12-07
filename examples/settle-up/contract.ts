import { defineContract, derived } from "stillpoint";
import { z } from "zod";
import { netBalances, unsettled } from "./net.ts";

const balances = z
  .record(z.string().min(1), z.number().int())
  .describe("Each person by id, with their balance in cents: positive if owed, negative if owing.");

const input = z.object({
  trips: z
    .array(z.object({ balances }))
    .min(1)
    .describe("Each trip's settled balances, filled from the expense_split runs named."),
});

export const contract = defineContract({
  name: "settle_up",
  version: 1,
  source: import.meta.url,
  description:
    "Nets several trips' balances into one per person, and the transfers that settle them all at once.",
  input,
  // Only the balances: the trips' own transfers are superseded by the netting, so a correction
  // to one of them changes nothing here.
  dependsOn: { trips: { contract: "expense_split", fields: ["balances"], many: true } },
  fields: {
    balances: derived(
      balances.describe(
        "Each person on any of the trips, by id, with the sum of their balances across the trips, in cents.",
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
        .describe("The payments that bring every net balance to zero."),
    ),
  },
  checks: [
    {
      id: "balance_is_sum_of_trips",
      description: "Each person's balance is the sum of their balances on the trips.",
      severity: "blocker",
      covers: ["balances"],
      gate: true,
      run: (v, context) => {
        const expected = netBalances(context.input.trips);
        const findings = [];
        for (const [person, cents] of Object.entries(expected)) {
          if (!Object.hasOwn(v.balances, person)) {
            findings.push({
              path: `balances.${person}`,
              message: `${person} is on a trip and needs a balance: ${cents}.`,
            });
          } else if (v.balances[person] !== cents) {
            findings.push({
              path: `balances.${person}`,
              message: `Should be ${cents}, the sum of ${person}'s balances on the trips.`,
            });
          }
        }
        for (const person of Object.keys(v.balances)) {
          if (!Object.hasOwn(expected, person)) {
            findings.push({ path: `balances.${person}`, message: `${person} is on no trip.` });
          }
        }
        return findings;
      },
    },
    {
      // Reads balances as well, but only runs once the gate has found every balance right.
      id: "transfers_settle_everyone",
      description: "Paying every transfer brings every net balance to zero.",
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
