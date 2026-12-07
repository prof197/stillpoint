import { defineContract, derived, extracted, list } from "stillpoint";
import { z } from "zod";
import { dollars, matchRequests } from "./requests.ts";

const input = z.object({
  settlement: z
    .object({
      transfers: z.array(
        z.object({
          from: z.string().min(1),
          to: z.string().min(1),
          cents: z.number().int().positive(),
        }),
      ),
    })
    .describe("The settled netting's transfers, filled from the settle_up run named."),
});

export const contract = defineContract({
  name: "payment_requests",
  version: 1,
  source: import.meta.url,
  description:
    "One payment request per transfer of a settled netting, each with a short note to its payer.",
  input,
  // Notes are drafted per transfer, by a model in practice: drafting from a netting that a
  // review may still change would pay for notes that get thrown away, so it waits.
  dependsOn: {
    settlement: { contract: "settle_up", fields: ["transfers"], requirePriorSettlement: true },
  },
  fields: {
    requests: list(
      {
        payer: extracted(z.string().min(1).describe("The transfer's payer: who is asked to pay.")),
        payee: extracted(z.string().min(1).describe("The transfer's recipient: who is paid.")),
        cents: extracted(z.number().int().positive().describe("The transfer's amount, in cents.")),
        note: derived(
          z
            .string()
            .min(1)
            .describe(
              "A short note to the payer that names the payee and the amount in dollars, such as $120.00.",
            ),
        ),
      },
      { description: "One request for each transfer of the settlement, in any order." },
    ),
  },
  checks: [
    {
      id: "one_request_per_transfer",
      description: "Each transfer has exactly one request, with its payer, payee and amount.",
      severity: "blocker",
      covers: ["requests"],
      run: (v, context) => {
        const { unrequested, unmatched } = matchRequests(
          context.input.settlement.transfers,
          v.requests,
        );
        return [
          ...unrequested.map(({ from, to, cents }) => ({
            path: "requests",
            message: `No request asks ${from} to pay ${to} ${dollars(cents)}.`,
          })),
          ...unmatched.map((index) => ({
            path: `requests.${index}`,
            message: "Matches no transfer that another request doesn't already match.",
          })),
        ];
      },
    },
    {
      id: "note_names_payee_and_amount",
      description: "Each note names its request's payee and amount in dollars.",
      severity: "blocker",
      covers: ["requests"],
      run: (v) =>
        v.requests.flatMap((request, index) =>
          request.note.includes(request.payee) && request.note.includes(dollars(request.cents))
            ? []
            : [
                {
                  path: `requests.${index}.note`,
                  message: `Name ${request.payee} and ${dollars(request.cents)} in the note.`,
                },
              ],
        ),
    },
  ],
});
