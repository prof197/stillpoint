import { defineContract, derived, extracted } from "stillpoint";
import { z } from "zod";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";

/** Gifts from this amount up need the goods-or-services statement. */
export const STATEMENT_FROM_CENTS = 250_00;

/** Roughly one printed page. */
export const PAGE_CHARACTERS = 2_000;

export const contract = defineContract({
  name: "donor_thank_you",
  version: 1,
  source: import.meta.url,
  description: "A thank-you letter for one gift to the Example Fund, ready to send.",
  input: z.object({ giftId: z.string().min(1).describe("The gift to thank, such as gift-001.") }),
  lookups: [findGift],
  fields: {
    donorName: extracted(z.string().min(1).describe("The donor's name as the gift ledger has it.")),
    giftCents: extracted(z.number().int().positive().describe("The gift's amount in cents.")),
    giftDate: extracted(z.iso.date().describe("The day the gift was received, YYYY-MM-DD.")),
    goodsCents: derived(
      z
        .number()
        .int()
        .nonnegative()
        .describe(
          "The value in cents of the goods or services the donor received for the gift; 0 if none.",
        ),
    ),
    letter: derived(
      z
        .string()
        .min(1)
        .describe("The letter, ready to send. Write amounts as US dollars with cents: $1,000.00."),
    ),
  },
  checks: [
    {
      id: "names_donor_and_amount",
      description: "The letter names the donor and states the gift amount in US dollars.",
      severity: "blocker",
      covers: ["letter", "donorName", "giftCents"],
      run: (v) => [
        ...(v.letter.includes(v.donorName)
          ? []
          : [{ path: "letter", message: `Name the donor: ${v.donorName}.` }]),
        ...(v.letter.includes(usd(v.giftCents))
          ? []
          : [{ path: "letter", message: `State the gift amount: ${usd(v.giftCents)}.` }]),
      ],
    },
    {
      id: "goods_or_services_statement",
      description:
        "For a gift of $250 or more, the letter states the value of what the donor received, " +
        "or that they received no goods or services.",
      severity: "blocker",
      covers: ["letter", "giftCents", "goodsCents"],
      run: (v) => {
        if (v.giftCents < STATEMENT_FROM_CENTS) return [];
        if (v.goodsCents === 0) {
          return /no goods or services/i.test(v.letter)
            ? []
            : [
                {
                  path: ["letter", "goodsCents"],
                  message: "Say that the donor received no goods or services for the gift.",
                },
              ];
        }
        return v.letter.includes(usd(v.goodsCents))
          ? []
          : [
              {
                path: ["letter", "goodsCents"],
                message: `State the value of what the donor received: ${usd(v.goodsCents)}.`,
              },
            ];
      },
    },
    {
      id: "fits_on_one_page",
      description: `The letter is at most ${PAGE_CHARACTERS} characters.`,
      severity: "flag",
      covers: ["letter"],
      run: (v) =>
        v.letter.length > PAGE_CHARACTERS
          ? [
              {
                path: "letter",
                message: `${v.letter.length} characters, more than one page (${PAGE_CHARACTERS}).`,
              },
            ]
          : [],
    },
  ],
});
