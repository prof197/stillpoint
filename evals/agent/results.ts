import { listMatchSchema } from "stillpoint";
import { z } from "zod";

/**
 * What a live agent-eval run leaves in the repo, and what replay reads back with no key: each
 * run's ledger as `ledgers/<contract>/<run id>.jsonl`, in the committed-ledger format, and
 * `results.json`, one entry per run. Replay judges each run's case again under the current
 * checks and must arrive at the same cells; the README's results table is built from this file.
 */

export const LEDGERS_DIR = new URL("./ledgers/", import.meta.url);
export const RESULTS_FILE = new URL("./results.json", import.meta.url);

export const providerSchema = z.enum(["anthropic", "openai", "google"]);
export type Provider = z.output<typeof providerSchema>;

export const cellSchema = z.enum(["good", "wrong_but_valid", "false_alarm", "caught"]);

const usd = z.number().nonnegative();

const objectionSchema = z.strictObject({
  checkId: z.string().min(1),
  path: z.array(z.string().min(1)).min(1),
});

export const runResultSchema = z.strictObject({
  runId: z.string().min(1),
  contract: z.string().min(1),
  population: z.string().min(1),
  provider: providerSchema,
  model: z.string().min(1),
  /** The agent-eval input the run filled: its id in its contract's inputs. */
  inputId: z.string().min(1),
  /**
   * The values the run was scored against, as the input held them then, so replay scores the
   * same case the same way without reading the inputs, and a changed input shows as a new run.
   */
  right: z.record(z.string(), z.json()),
  /** Parts of a scored list's items the run wasn't scored on, as the input named them. */
  unscoredParts: z.array(z.string()).optional(),
  /**
   * Right values withdrawn after the run because its input doesn't determine them: they're
   * gone from `right`, so the fields are unscored for this run, and the table gives the reason.
   */
  withdrawn: z
    .strictObject({ fields: z.array(z.string().min(1)).min(1), reason: z.string().min(1) })
    .optional(),
  /** How the input paired each named list's items with the right ones. */
  match: z.record(z.string(), listMatchSchema).optional(),
  outcome: z.discriminatedUnion("kind", [
    /** The run reached the automated reviewer, which labeled it; scored from that case. */
    z.strictObject({
      kind: z.literal("scored"),
      reviewSeq: z.number().int().positive(),
      cell: cellSchema,
      wrongFields: z.array(z.string()),
      /** Fields with no right value, left out of the cell: listed per contract in the table. */
      unscored: z.array(z.string()),
      objections: z.array(objectionSchema),
      /**
       * Blockers and flags that fired only at unscored fields: out of the cell, but counted per
       * contract in the table so those checks still show their work.
       */
      unscoredObjections: z.array(objectionSchema),
      missing: z.array(z.string()),
    }),
    /**
     * The run stopped for a reason that isn't the agent's work, such as a provider error or the
     * spend cap, so it isn't scored; the table counts it on its own.
     */
    z.strictObject({ kind: z.literal("unfinished"), reason: z.string().min(1) }),
  ]),
  /** Tokens the run's model calls used, as the provider reported them. */
  tokens: z.strictObject({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
  }),
  /** What those tokens cost at the list prices the run used. */
  costUsd: usd,
});
export type RunResult = z.output<typeof runResultSchema>;

export const resultsSchema = z.strictObject({
  /** In contract, provider, input and run id order, so a rerun's diff is readable. */
  runs: z.array(runResultSchema),
});
export type Results = z.output<typeof resultsSchema>;

const PROVIDER_ERROR = /^(provider error: [^:;]+: HTTP (\d{3})(?:: [A-Z_]+)?)(?:: [^;]*)?/;

/**
 * An unfinished run's reason as the reports print it. A provider error keeps the provider, the
 * HTTP status and its code, and drops the provider's own message, which can run to a paragraph of
 * account and billing advice; a refused payment is named as such. `results.json` keeps the reason
 * as it was recorded.
 */
export function reportedReason(reason: string): string {
  return reason.replace(PROVIDER_ERROR, (_match, head: string, status: string) =>
    status === "402" ? `${head}, a billing refusal: the account's credit had run out` : head,
  );
}
