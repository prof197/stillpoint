import { z } from "zod";

/**
 * A person's blind answers to a judgment's questions on a sample of recorded work, kept as one
 * JSON file. Blind means the person answered without seeing the model's answers, so their
 * agreement with the model can be read before real reviews carry answers of their own.
 *
 * Each label names the judgment request it answers by its key (`judgmentRequest(...).key`),
 * which hashes the model, the questions and exactly the values and sources the model was shown:
 * a label is matched with the model's answers for that key, wherever they were recorded (the
 * ledger's judged events, or a committed cache), and a label whose key has none is listed as
 * unmatched, never dropped. The contract's name and version say whose questions were answered.
 *
 * Blind labels count as a person's answers, but they're shown as their own row and never pooled
 * with answers given in live reviews: a person labeling a sample at a desk isn't a person
 * settling work in the loop.
 *
 * ```json
 * {
 *   "labeledBy": "Riley Example",
 *   "at": "2026-12-01T10:00:00Z",
 *   "contract": { "name": "donor_thank_you", "version": 2 },
 *   "labels": [
 *     { "key": "<64 hex characters>", "answers": { "thanksForGift": true, "tone": "warm" } }
 *   ]
 * }
 * ```
 */
export const blindLabelsSchema = z
  .strictObject({
    /** The person who answered, by name. */
    labeledBy: z.string().min(1),
    /** When the labels were made, ISO 8601. */
    at: z.iso.datetime({ offset: true }),
    /** The contract whose judgment's questions were answered. */
    contract: z.strictObject({ name: z.string().min(1), version: z.number().int().positive() }),
    labels: z
      .array(
        z.strictObject({
          /** The judgment request the label answers. */
          key: z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex"),
          /** The person's answer to each question, by question id. */
          answers: z.record(z.string(), z.json()),
        }),
      )
      .min(1),
  })
  .superRefine((file, ctx) => {
    // A key labeled twice would count one piece of work twice toward agreement.
    const seen = new Set<string>();
    file.labels.forEach((label, index) => {
      if (seen.has(label.key)) {
        ctx.addIssue({
          code: "custom",
          path: ["labels", index, "key"],
          message: "is labeled more than once",
        });
      }
      seen.add(label.key);
    });
  });
export type BlindLabels = z.output<typeof blindLabelsSchema>;
