import { z } from "zod";
import type { JudgmentRequest } from "../contract/index.ts";

type RequestQuestions = JudgmentRequest["questions"];

/**
 * The JSON Schema of one reply holding every question's answer: an object with one property per
 * question id, each its question's answer schema, all required and nothing else allowed. It is
 * what a structured reply is held to, and what answers are parsed against wherever they come
 * from.
 */
export function answersJsonSchema(questions: RequestQuestions): Record<string, unknown> {
  return {
    type: "object",
    properties: Object.fromEntries(
      questions.map((question) => [question.id, { ...question.answer, description: question.ask }]),
    ),
    required: questions.map((question) => question.id),
    additionalProperties: false,
  };
}

export type ParsedAnswers =
  | { readonly ok: true; readonly answers: Readonly<Record<string, unknown>> }
  | { readonly ok: false; readonly error: string };

/**
 * Answers held to the request's questions: one per question, each matching its question's JSON
 * Schema, and none for a question the request doesn't ask. The request carries its answers'
 * schemas as JSON Schema, not Zod, since that's what the model is shown and what a cache keys
 * on; Zod reads them back, so a model's reply and a cached line are parsed the same way.
 */
export function parseAnswers(questions: RequestQuestions, answers: unknown): ParsedAnswers {
  let schema: z.ZodType;
  try {
    schema = z.strictObject(
      Object.fromEntries(
        questions.map((question) => [question.id, z.fromJSONSchema(question.answer)]),
      ),
    );
  } catch (error) {
    return { ok: false, error: `A question's answer schema can't be read: ${messageOf(error)}` };
  }
  const parsed = schema.safeParse(answers);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  return { ok: true, answers: parsed.data as Record<string, unknown> };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
