import { defineContract, derived, extracted } from "stillpoint";
import { z } from "zod";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";

/** Gifts from this amount up need the goods-or-services statement. */
export const STATEMENT_FROM_CENTS = 250_00;

/** Roughly one printed page. */
export const PAGE_CHARACTERS = 2_000;

/**
 * Gifts from this amount up get no slack: one tone question answered no sends the letter to a
 * person, where a smaller gift's letter may miss one.
 */
export const NO_SLACK_FROM_CENTS = 1_000_00;

// What each tone question says when it's answered no, for the flag's message.
const MISSED = {
  thanksThisGift: "doesn't thank the donor for this specific gift",
  readsWarm: "wouldn't read as warm and personal to the donor",
} as const;

export const contract = defineContract({
  name: "donor_thank_you",
  version: 2,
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
  judgment: {
    // Pinned so the answers, and the cache that holds them, mean the same thing run to run.
    model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    questions: {
      thanksThisGift: {
        ask: "Does the letter thank the donor for this specific gift?",
        covers: ["letter"],
        answer: z.boolean(),
      },
      readsWarm: {
        ask: "Would the donor read this letter as warm and personal?",
        covers: ["letter"],
        answer: z.boolean(),
      },
      register: {
        ask: "Which best describes the letter's register?",
        covers: ["letter"],
        answer: z.enum(["formal", "warm", "casual"]),
      },
    },
    judge: (answers, values) => {
      const missed = (["thanksThisGift", "readsWarm"] as const).filter((id) => !answers[id]);
      const allowed = values.giftCents >= NO_SLACK_FROM_CENTS ? 0 : 1;
      return [
        ...(missed.length > allowed
          ? [
              {
                severity: "flag" as const,
                questions: missed,
                path: "letter",
                message: `The letter ${missed.map((id) => MISSED[id]).join(" and ")}; ${
                  allowed === 0
                    ? `a gift of ${usd(NO_SLACK_FROM_CENTS)} or more allows no miss`
                    : "a smaller gift allows one miss, not two"
                }.`,
              },
            ]
          : []),
        ...(answers.register === "casual"
          ? [
              {
                severity: "info" as const,
                questions: ["register" as const],
                path: "letter",
                message: "The letter reads as casual.",
              },
            ]
          : []),
      ];
    },
  },
});
