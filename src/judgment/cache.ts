import { z } from "zod";

/**
 * One request's answers as a cache keeps them: the request's key, the model that gave them, the
 * answers, what the call cost and when it was made. A committed cache is how replay and CI judge
 * recorded runs without a key: the same request finds the same answers.
 */
export const cachedAnswersSchema = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex"),
  model: z.strictObject({ provider: z.string().min(1), id: z.string().min(1) }),
  answers: z.record(z.string(), z.json()),
  costUsd: z.number().nonnegative(),
  at: z.iso.datetime({ offset: true }),
});
export type CachedAnswers = z.output<typeof cachedAnswersSchema>;

/** Where answers are kept by request key, so a request is put to a model at most once. */
export interface JudgmentCache {
  get(key: string): Promise<CachedAnswers | undefined>;
  /** Keeps the first answers for a key; a later put for the same key changes nothing. */
  put(entry: CachedAnswers): Promise<void>;
}
