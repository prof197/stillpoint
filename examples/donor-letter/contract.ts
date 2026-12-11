import { defineContract, derived, extracted, scale } from "stillpoint";
import { z } from "zod";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";

/** Gifts from this amount up need the goods-or-services statement. */
export const STATEMENT_FROM_CENTS = 250_00;

/** Roughly one printed page. */
export const PAGE_CHARACTERS = 2_000;

/**
 * Gifts from this amount up are large: their letter must reach a higher warmth level than a
 * smaller gift's before it settles without a person.
 */
export const NO_SLACK_FROM_CENTS = 1_000_00;

/** The lowest warmth level a letter settles at: a large gift's, and any other gift's. */
export const WARMTH_BAR = { large: 4, other: 3 } as const;

// Each level adds one thing to the level below, something a person can point to in the letter, so
// a letter fits one level and a person and the model place it alike. A letter can draw only on
// the gift record and the sources it cites: what the donor received is there, and sometimes a
// note, but nothing says what the Fund does with a gift, so no level rewards impact the sources
// can't support.
//
// Version 3's level 3 gave "its work" as an example while its criteria sent a letter between two
// levels to the lower one, so the model read a generic line about the Fund's work as short of
// level 3 and put nearly every letter at 2. Version 4 says outright that such a line counts, and
// keeps the lower level for a letter that matches neither level's text.
const WARMTH_LEVELS = {
  1:
    "States the facts the letter must carry, such as the name, the amount and the date, and no " +
    "sentence thanks the donor, as a receipt or a confirmation of payment would.",
  2:
    "Thanks the donor, but says nothing of what the gift supports beyond the Fund's name: the " +
    'thanks stands alone, or comes with a phrase that names nothing, such as "it really helps".',
  3:
    "Thanks the donor and says what the gift supports beyond the Fund's name, such as its " +
    "programs, its work, its mission or the people it serves. A generic mention counts, in a " +
    'stock phrase that would suit any donor, such as "your support helps us carry out our work" ' +
    'or "helps us continue our mission". Nothing else in it is particular to this donor.',
  4:
    "Does all of level 3, and has a sentence written to this donor about a detail particular to " +
    "them beyond the name, amount, date and goods statement: the event or items they received, " +
    "spoken of to them rather than listed, or a detail from another source the letter cites, " +
    "such as their table at an event.",
  5:
    "Does all of level 4, and replies to words the donor wrote, such as a note sent with the " +
    "gift that the letter cites: it answers what they said or asked, rather than only repeating " +
    "it.",
};

const WARMTH_CRITERIA =
  "Read the letter, and its cited sources only to tell which details are particular to this " +
  "donor. Check in order: does a sentence thank the donor; does the letter say what the gift " +
  "supports beyond the Fund's name, where a generic mention of its work or mission counts; " +
  "does a sentence speak to this donor about a detail particular to them beyond the name, amount, " +
  "date and goods statement; does it reply to words the donor wrote. Answer the highest level " +
  "whose addition the letter has, along with every lower level's: a letter that lacks one " +
  "level's addition stays below it, whatever else it does. Choose the lower of two levels only " +
  "when the letter matches neither level's text. The facts a letter must state, and phrases " +
  "that would suit any donor, never lift it above level 3.";

export const contract = defineContract({
  name: "donor_thank_you",
  version: 5,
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
  // A letter has many right wordings, so replay holds it to the checks and the judgment, not to
  // the accepted text.
  free: ["letter"],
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
  judgment: {
    // Pinned so the answers, and the cache that holds them, mean the same thing run to run.
    model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    questions: {
      warmth: {
        ask: "How warm is the letter toward this donor, on the scale from 1 to 5?",
        criteria: WARMTH_CRITERIA,
        covers: ["letter"],
        answer: scale({ from: 1, to: 5, levels: WARMTH_LEVELS, tolerance: 1 }),
      },
    },
    judge: (answers, values) => {
      const large = values.giftCents >= NO_SLACK_FROM_CENTS;
      const bar = large ? WARMTH_BAR.large : WARMTH_BAR.other;
      if (answers.warmth >= bar) return [];
      const gift = large
        ? `a gift of ${usd(NO_SLACK_FROM_CENTS)} or more`
        : `a gift under ${usd(NO_SLACK_FROM_CENTS)}`;
      return [
        {
          severity: "flag",
          questions: ["warmth"],
          path: "letter",
          message: `The letter's warmth is level ${answers.warmth} of 5; ${gift} needs level ${bar}.`,
        },
      ];
    },
  },
});
