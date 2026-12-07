import { describe, expect, it } from "vitest";
import { z } from "zod";
import { answersJsonSchema, parseAnswers } from "./answers.ts";
import { costOf, inputTokenBound, JUDGMENT_PRICES, worstCase } from "./prices.ts";

const answerOf = (schema: z.ZodType) => {
  const { $schema: _, ...answer } = z.toJSONSchema(schema);
  return answer;
};

const questions = [
  { id: "thanks", ask: "Does the note thank the person?", answer: answerOf(z.boolean()) },
  {
    id: "register",
    ask: "How formal is the note?",
    answer: answerOf(z.enum(["formal", "warm"])),
  },
];

describe("answers", () => {
  it("are one required property per question, each its question's schema, nothing else", () => {
    expect(answersJsonSchema(questions)).toEqual({
      type: "object",
      properties: {
        thanks: { type: "boolean", description: "Does the note thank the person?" },
        register: {
          type: "string",
          enum: ["formal", "warm"],
          description: "How formal is the note?",
        },
      },
      required: ["thanks", "register"],
      additionalProperties: false,
    });
  });

  it("parse when each matches its question's schema", () => {
    expect(parseAnswers(questions, { thanks: true, register: "warm" })).toEqual({
      ok: true,
      answers: { thanks: true, register: "warm" },
    });
  });

  it.each([
    ["a missing answer", { thanks: true }],
    ["an answer of the wrong type", { thanks: "yes", register: "warm" }],
    ["a choice the question doesn't offer", { thanks: true, register: "casual" }],
    ["an answer to no question", { thanks: true, register: "warm", extra: 1 }],
    ["something other than an object", ["warm"]],
  ])("refuse %s", (_, answers) => {
    const parsed = parseAnswers(questions, answers);
    expect(parsed.ok).toBe(false);
  });

  it("refuse a schema they can't read rather than pass anything", () => {
    const odd = [{ id: "q", ask: "?", answer: { type: "no-such-type" } }];
    expect(parseAnswers(odd, { q: true })).toMatchObject({ ok: false });
  });
});

describe("prices", () => {
  const sonnet = { provider: "anthropic", id: "claude-sonnet-5-5" };

  it("cost tokens at the model's list prices", () => {
    const price = JUDGMENT_PRICES["anthropic/claude-sonnet-5-5"];
    if (price === undefined) throw new Error("unpriced");
    expect(costOf(price, { inputTokens: 1_000_000, outputTokens: 100_000 })).toBeCloseTo(3, 10);
  });

  it("bound a call before it's sent from its body's bytes and its max output", () => {
    expect(inputTokenBound(1_000)).toBe(10_192);
    expect(worstCase(sonnet, { bodyBytes: 1_000, maxOutputTokens: 8_192 })).toEqual({
      ok: true,
      worst: {
        inputTokens: 10_192,
        outputTokens: 8_192,
        costUsd: (10_192 * 2 + 8_192 * 10) / 1_000_000,
      },
    });
  });

  it("refuse an unpriced model rather than guess", () => {
    const bound = worstCase(
      { provider: "anthropic", id: "model-z" },
      { bodyBytes: 10, maxOutputTokens: 10 },
    );
    expect(bound).toEqual({
      ok: false,
      error: expect.stringMatching(/No price for anthropic\/model-z/),
    });
  });
});
