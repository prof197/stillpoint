import { z } from "zod";
import { type AnyContract, citationSchema, type JudgmentSource } from "../contract/index.ts";
import {
  automatedSchema,
  type draftSchema,
  type Ledger,
  reasonSchema,
  recordedFindingSchema,
  type StoredEvent,
} from "../ledger/index.ts";

/**
 * The run API: how an agent fills a contract, through the MCP tools or the run wrapper, and how
 * a person reviews the result, through the CLI or an app's own queue. Every result is a Zod
 * schema, so the tools, the scripted client and the CLI parse one shape. Every call returns a
 * promise, because the ledger does; validation inside them stays synchronous.
 */

const json = z.json();

/** One upstream run a downstream run's input is filled from, as the agent cites it. */
const upstreamViewSchema = z.strictObject({
  dependency: z.string(),
  runId: z.string(),
  sourceId: z.string(),
  values: z.record(z.string(), json),
});

/** What `start_run` tells the agent: the fields, the checks, and what no check covers. */
export const startedRunSchema = z.strictObject({
  runId: z.string().min(1),
  contract: z.strictObject({ name: z.string(), version: z.number().int().positive() }),
  fields: z.array(
    z.strictObject({
      name: z.string(),
      kind: z.enum(["extracted", "derived", "list"]),
      description: z.string().optional(),
      parts: z
        .array(
          z.strictObject({
            name: z.string(),
            kind: z.enum(["extracted", "derived"]),
            description: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
  checks: z.array(
    z.strictObject({
      id: z.string(),
      severity: z.enum(["blocker", "flag", "info"]),
      covers: z.array(z.string()),
      gate: z.boolean(),
    }),
  ),
  unchecked: z.array(z.string()),
  /** Fields the contract's judgment reads: a model judges them at submit, after the checks. */
  judged: z.array(z.string()),
  blockedSubmitLimit: z.number().int().positive(),
  /**
   * The upstream runs the input was filled from: for each, the dependency it fills, the values
   * it gave and the source id to cite them by, with `at` a path inside those values.
   */
  upstream: z.array(upstreamViewSchema).optional(),
});
export type StartedRun = z.output<typeof startedRunSchema>;

/** A lookup's result and the source it was recorded as, which values can cite. */
export const lookupCallResultSchema = z.strictObject({ sourceId: z.string().min(1), result: json });
export type LookupCallResult = z.output<typeof lookupCallResultSchema>;

/** What an offer sends: values for some or all fields, their citations, and supplied text. */
export const offerInputSchema = z.strictObject({
  values: z.record(z.string(), json),
  citations: z.record(z.string(), z.array(citationSchema)).default({}),
  /** Text the agent found with its own tools, kept as a source it can cite, as its own word. */
  supplied: z.array(z.strictObject({ id: z.string().min(1), text: z.string() })).default([]),
});
export type OfferInput = z.input<typeof offerInputSchema>;

/** The findings on the draft this offer makes, and whether it's complete. */
export const offerResultSchema = z.strictObject({
  offerSeq: z
    .number()
    .int()
    .positive()
    .describe(
      "The offer's position in the run's record, where the run's start is 1 and each lookup and offer after it counts: not a count of offers. A person approving the offer names this number.",
    ),
  outcome: z.enum(["valid", "invalid", "incomplete"]),
  complete: z.boolean(),
  findings: z.array(recordedFindingSchema),
  missing: z.array(z.string()),
});
export type OfferResult = z.output<typeof offerResultSchema>;

export const submitModeSchema = z.enum(["complete", "as_is"]);

const [
  blockerReason,
  missingReason,
  flagReason,
  reviseReason,
  revisedReason,
  judgmentFailedReason,
  asIsReason,
  assistReason,
  exhaustedReason,
  spotCheckReason,
  chainReason,
  refilledReason,
] = reasonSchema.options;
const said = { message: z.string().min(1) };

/**
 * A reason as the agent gets it: the recorded reason with a sentence saying what it means. The
 * ledger keeps only the reason; the sentence is for an agent that would otherwise guess, and an
 * agent told only "assist" guesses that its own offer caused the review.
 */
export const explainedReasonSchema = z.discriminatedUnion("kind", [
  blockerReason.extend(said),
  missingReason.extend(said),
  flagReason.extend(said),
  reviseReason.extend(said),
  revisedReason.extend(said),
  judgmentFailedReason.extend(said),
  asIsReason.extend(said),
  assistReason.extend(said),
  exhaustedReason.extend(said),
  spotCheckReason.extend(said),
  chainReason.extend(said),
  refilledReason.extend(said),
]);
export type ExplainedReason = z.output<typeof explainedReasonSchema>;

/**
 * Where a submit went and every reason why. A blocked run stays open for another offer, until
 * its limit of blocked submits suspends it for exhaustion and sends it to review.
 */
export const submitResultSchema = z.strictObject({
  result: z.enum(["blocked", "review", "settled"]),
  reasons: z.array(explainedReasonSchema),
  blockedSubmits: z.number().int().nonnegative(),
  blockedSubmitLimit: z.number().int().positive(),
  /** The settled values, when the submit settled the run. */
  values: z.record(z.string(), json).optional(),
});
export type SubmitResult = z.output<typeof submitResultSchema>;

/**
 * A run's state: `open` while the agent may offer and submit, `review` while it waits for a
 * person, `settled` once its values are final, `rejected` when a person closed it unsettled.
 */
export const runStatusSchema = z.enum(["open", "review", "settled", "rejected"]);
export type RunStatus = z.output<typeof runStatusSchema>;

/**
 * One run a chain still waits on before it settles, and for what: its agent's offer and submit,
 * a person's decision, or a blocker a person must correct or override.
 */
export const chainWaitSchema = z.strictObject({
  runId: z.string().min(1),
  on: z.enum(["agent", "decision", "blocker"]),
  message: z.string().min(1),
});
export type ChainWait = z.output<typeof chainWaitSchema>;

/** What `get_run` returns: the status, the latest submit's reasons, and any settled values. */
export const runViewSchema = z.strictObject({
  runId: z.string().min(1),
  contract: z.strictObject({ name: z.string(), version: z.number().int().positive() }),
  population: z.string(),
  status: runStatusSchema,
  reasons: z.array(explainedReasonSchema),
  values: z.record(z.string(), json).optional(),
  /**
   * Every run in this run's chain, this one included, in the order they started: the runs
   * linked to it, upstream or downstream, without waiting for settlement. They're reviewed as
   * one and settle together. Absent for a run in no chain.
   */
  chain: z.array(z.string().min(1)).min(2).optional(),
  /** The runs of this run's chain it still waits on, this one included; absent when none. */
  chainWaits: z.array(chainWaitSchema).min(1).optional(),
  /**
   * For a run filled from upstream runs: its input and upstream values as they stand, which a
   * refill changes, and its blocked-submit limit, so an agent sent back by a refill can offer
   * again from what get_run returns.
   */
  input: json.optional(),
  upstream: z.array(upstreamViewSchema).optional(),
  blockedSubmitLimit: z.number().int().positive().optional(),
});
export type RunView = z.output<typeof runViewSchema>;

/** The agent's side of a run. */
export interface RunApi {
  startRun(
    contract: string,
    input: unknown,
    options?: {
      readonly client?: { readonly name: string; readonly version: string };
      readonly label?: string;
      readonly fulfiller?: {
        readonly name: string;
        readonly version: number;
        readonly configHash: string;
        /**
         * The fulfiller takes over work people have reviewed, such as plain code or a cheaper
         * model in place of an agent: its run starts only once its population's latest
         * qualification reproduced every generated eval. Not part of its identity.
         */
        readonly swap?: boolean;
      };
      /**
       * The upstream runs to fill the input from, by dependency: one run id, or several for a
       * dependency that takes many, in the order its list should hold them. The input itself
       * leaves those keys out; stillpoint fills them from the runs' values and records each run
       * as a source. An upstream run must be its dependency's contract, and have submitted an
       * offer with no blockers that holds every field the dependency reads; for a dependency
       * that requires prior settlement, it must have settled.
       */
      readonly upstream?: Readonly<Record<string, string | readonly string[]>>;
    },
  ): Promise<StartedRun>;
  /** Calls the lookup and records the call: its result as a source, or its error. */
  lookup(runId: string, lookup: string, args: unknown): Promise<LookupCallResult>;
  offer(runId: string, offer: OfferInput): Promise<OfferResult>;
  submit(runId: string, mode: z.input<typeof submitModeSchema>): Promise<SubmitResult>;
  getRun(runId: string): Promise<RunView>;
}

/** A person's verdict on a flag they cleared. */
export const verdictSchema = z.strictObject({
  checkId: z.string().min(1),
  path: z.array(z.string().min(1)).min(1),
  /** For a judgment flag, the questions it rests on, since several can share a path. */
  questions: z.array(z.string().min(1)).min(1).optional(),
  verdict: z.enum(["right", "wrong"]),
});

/**
 * The reviewer's own answers to the judgment's questions, by question id, each parsed by its
 * question's schema. Agreement with the model is measured on these, one question at a time.
 */
export const reviewAnswersSchema = z.record(z.string().min(1), json);

/**
 * Who reviews: a person, by name, or an automated reviewer, recorded as automated so its label
 * never passes as a person's.
 */
export const reviewerInputSchema = z.union([z.string().min(1), automatedSchema]);

export const approveInputSchema = z.strictObject({
  by: reviewerInputSchema,
  /** The offer the person saw; an approval covers that version of the draft only. */
  offerSeq: z.number().int().positive(),
  verdicts: z.array(verdictSchema).default([]),
  answers: reviewAnswersSchema.optional(),
  /** Fields the reviewer didn't judge: an automated reviewer names those it has no value for. */
  unjudged: z.array(z.string().min(1)).optional(),
});

export const correctInputSchema = z.strictObject({
  by: reviewerInputSchema,
  /** The person's values for the fields they change, stored as an offer by a person. */
  values: z.record(z.string(), json),
  citations: z.record(z.string(), z.array(citationSchema)).default({}),
  notes: z.record(z.string(), z.string().min(1)).default({}),
  verdicts: z.array(verdictSchema).default([]),
  /** Settles despite a blocker, with the reason recorded in the case. */
  override: z.strictObject({ reason: z.string().min(1) }).optional(),
  answers: reviewAnswersSchema.optional(),
  /** Fields the reviewer didn't judge: an automated reviewer names those it has no value for. */
  unjudged: z.array(z.string().min(1)).optional(),
});

export const rejectInputSchema = z.strictObject({
  by: reviewerInputSchema,
  reason: z.string().min(1),
});

export const approveRestInputSchema = z.strictObject({ by: reviewerInputSchema });

/** What a review did: the run's new status, its settled values, and any blocker that stood. */
export const reviewResultSchema = z.strictObject({
  status: runStatusSchema,
  values: z.record(z.string(), json).optional(),
  blockers: z.array(recordedFindingSchema).default([]),
  /** Fields the draft still lacks; like a blocker, a gap keeps a correction from settling. */
  missing: z.array(z.string()).default([]),
  /**
   * For a run in a chain the review left unsettled, though nothing of its own stands: what the
   * chain still waits on before it settles together.
   */
  chainWaits: z.array(chainWaitSchema).min(1).optional(),
  /** For approve-the-rest, every run it approved, in the order they started. */
  approved: z.array(z.string().min(1)).optional(),
  /**
   * For approve-the-rest, every run of the chain it left for a person or an agent, in the order
   * they started, each with what it still needs.
   */
  undecided: z
    .array(z.strictObject({ runId: z.string().min(1), reason: z.string().min(1) }))
    .min(1)
    .optional(),
});
export type ReviewResult = z.output<typeof reviewResultSchema>;

/** Everything a person needs to decide one run: its draft, findings, sources and reasons. */
export interface RunDetail {
  readonly view: RunView;
  readonly draft: z.output<typeof draftSchema> | undefined;
  readonly offerSeq: number | undefined;
  readonly history: readonly StoredEvent[];
}

/**
 * The person's side: the documented review API that the CLI is a thin layer over.
 *
 * Runs in a chain are reviewed together and settle together. Each run still takes its own
 * approval or correction, on its own fields; a correction to a field a downstream run reads
 * fills that run's input again, so an approval it had no longer covers it. Once every run in the
 * chain that waits for a person has a decision covering its latest draft, and none has a blocker
 * standing, the chain settles in one append. Rejecting a run also rejects every run downstream
 * of it in the chain, since their inputs came from it; the rest settle without them.
 *
 * A refilled run goes back to its agent, open, for a new offer, and the chain waits for its
 * submit; a person may instead correct it, or reject it, directly. Nothing approves the draft a
 * refill left stale. A run whose clean submit at auto was held only for its chain needs no
 * decision of its own and settles with the chain on that submit.
 */
export interface ReviewApi {
  /**
   * Runs waiting for a person, optionally for one population, oldest first. A refilled run,
   * back with its agent, is listed too, open with its `refilled` reason: its chain waits on it,
   * and a person may correct it in its agent's place.
   */
  waiting(filter?: { readonly population?: string }): Promise<readonly RunView[]>;
  show(runId: string): Promise<RunDetail>;
  approve(runId: string, input: z.input<typeof approveInputSchema>): Promise<ReviewResult>;
  correct(runId: string, input: z.input<typeof correctInputSchema>): Promise<ReviewResult>;
  reject(runId: string, input: z.input<typeof rejectInputSchema>): Promise<ReviewResult>;
  /**
   * Approves, in one call and each on its own run, the latest draft of every clean run in this
   * run's chain still waiting for a person's decision, then settles the chain if nothing else
   * holds it. It decides nothing a person should look at one run at a time, so it never approves
   * a run carrying a flag (which needs a verdict), a blocker or a gap; those, runs waiting for
   * their agent (a refilled one included) and runs with a correction's blocker standing are
   * left as they are and listed in `undecided`, each with what it needs. With no clean run to
   * approve, it refuses with `invalid_review`, recording nothing, and the refusal lists each.
   */
  approveRest(runId: string, input: z.input<typeof approveRestInputSchema>): Promise<ReviewResult>;
}

/** What a loop runs on. The clock and the run ids are passed in, so tests and replay repeat. */
export interface LoopOptions {
  readonly ledger: Ledger;
  readonly contracts: readonly AnyContract[];
  /** ISO 8601 with an offset; the system clock by default. Tests pass a fixed one. */
  readonly now?: () => string;
  /** A random UUID by default. */
  readonly newRunId?: () => string;
  /** Blocked submits before a run is suspended for exhaustion; per contract, 3 by default. */
  readonly blockedSubmitLimit?: Readonly<Record<string, number>>;
  /**
   * Hours a run may sit open with nothing appended before stats count it as abandoned; per
   * contract, 24 by default. Nothing closes the run: abandonment is worked out when stats are
   * read, so a run that resumes late is simply open again.
   */
  readonly idleLimitHours?: Readonly<Record<string, number>>;
  /**
   * At auto, one clean run in this many still goes to a person as a spot check; per contract,
   * 20 by default.
   */
  readonly spotCheckEvery?: Readonly<Record<string, number>>;
  /**
   * Where a submit gets the judgment's answers, for contracts that have a judgment: a call to
   * the pinned model, or a cache of earlier answers. Required when any contract has one.
   */
  readonly judgment?: JudgmentSource;
}

export type RunErrorCode =
  | "unknown_contract"
  | "unknown_run"
  | "invalid_input"
  | "unknown_lookup"
  | "invalid_args"
  /**
   * A tool call's own arguments, around what the run takes, don't parse: a missing `runId`, or
   * a key the tool doesn't take. Only the MCP tools have them.
   */
  | "invalid_call"
  | "lookup_failed"
  | "run_closed"
  | "not_in_review"
  | "stale_approval"
  | "invalid_offer"
  /** A submit's mode is neither `complete` nor `as_is`. */
  | "invalid_mode"
  /**
   * An approval of a draft that still has a blocker or a missing field; only a correction, with
   * an override if one stands, can settle it.
   */
  | "blocked_draft"
  /**
   * A review's input doesn't parse, or names a flag, field or question the reviewed draft
   * doesn't have.
   */
  | "invalid_review"
  /**
   * The upstream runs named can never fill this input: a dependency the contract doesn't
   * declare, one left unnamed, the wrong number of runs, a run that doesn't exist or is another
   * contract's, or one that was rejected or ended with a blocker standing.
   */
  | "invalid_upstream"
  /**
   * An upstream run named can't fill the input yet: it hasn't submitted, or it must settle
   * first and hasn't. Starting again once it has will work.
   */
  | "upstream_waiting"
  /**
   * A fulfiller declared as a swap hasn't qualified for this contract version: no replay of the
   * generated evals is recorded for its population, or the latest one missed a case.
   */
  | "unqualified";

/**
 * A call the run can't take. The MCP tools return it to the agent as a tool error, and the CLI
 * prints it; a failed lookup is also recorded in the ledger with its error.
 */
export class RunError extends Error {
  readonly code: RunErrorCode;

  constructor(code: RunErrorCode, message: string) {
    super(message);
    this.name = "RunError";
    this.code = code;
  }
}

export const DEFAULT_BLOCKED_SUBMIT_LIMIT = 3;

export const DEFAULT_IDLE_LIMIT_HOURS = 24;

export const DEFAULT_SPOT_CHECK_EVERY = 20;
