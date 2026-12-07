import { z } from "zod";
import { canonicalJson, type Source } from "../contract/index.ts";
import {
  citationsSchema,
  lookupCalledSchema,
  reviewedSchema,
  reviewerSchema,
  runStartedSchema,
  type StoredEvent,
  type StoredEventOf,
  upstreamLinkSchema,
} from "./events.ts";

const json = z.json();
const values = z.record(z.string(), json);

/**
 * One person's review of one run, as an eval case: what the agent was given and found, what it
 * offered, and what the person decided. Every case is derived from the run's events by
 * `casesOf`, never stored on its own, so every ledger gives the same cases for the same history.
 */
export const labeledCaseSchema = z.strictObject({
  runId: z.string().min(1),
  population: z.string().min(1),
  contract: runStartedSchema.shape.contract,
  /**
   * The run's input at the review: as it started, or as it was filled again from an upstream
   * run a person corrected, so a downstream case holds the upstream values that were accepted.
   */
  input: json,
  /**
   * The upstream runs that input was filled from, each a source the run could cite; absent for a
   * run with no dependency.
   */
  upstream: z.array(upstreamLinkSchema).min(1).optional(),
  /** When the run started: the time its checks read, so the case's offer can be judged again. */
  startedAt: runStartedSchema.shape.at,
  /** Every lookup call the run made before the review, with its result or its error. */
  lookups: z.array(
    z.strictObject({
      lookup: lookupCalledSchema.shape.lookup,
      args: json,
      result: lookupCalledSchema.shape.result,
    }),
  ),
  /** The reviewed event's seq: with the run id, what names the case. */
  reviewSeq: z.number().int().positive(),
  reviewedAt: reviewedSchema.shape.at,
  /** The agent's last offer before the review; absent when the agent never offered. */
  agentOfferSeq: z.number().int().positive().optional(),
  /** That offer's draft values; empty when the agent never offered. */
  agentValues: values,
  /** That offer's draft citations, so the case's offer can be judged again offline. */
  agentCitations: citationsSchema,
  /** Text the agent supplied with its offers before the review, each a source it could cite. */
  supplied: z.array(z.strictObject({ sourceId: z.string().min(1), content: z.string() })),
  /** The values the review settled; absent for a reject, or a correction that didn't settle. */
  acceptedValues: values.optional(),
  /**
   * The settled offer's citations, beside its values: the agent's for an approval, the
   * person's for a correction, where a corrected value keeps only the citations it was given.
   */
  acceptedCitations: citationsSchema.optional(),
  /** Fields whose accepted value differs from the agent's, in name order. */
  changedFields: z.array(z.string()),
  action: reviewedSchema.shape.action,
  /** Who labeled the case: a person, or an automated reviewer, never passing as a person. */
  reviewer: reviewerSchema,
  verdicts: reviewedSchema.shape.verdicts,
  /** Each corrected field's value before and after, with the person's note. */
  changes: reviewedSchema.shape.changes,
  /** Why the person settled a correction despite a blocker. */
  overrideReason: z.string().min(1).optional(),
  /** Why the person rejected the run. */
  rejectReason: z.string().min(1).optional(),
});
export type LabeledCase = z.output<typeof labeledCaseSchema>;

/**
 * The labeled cases in one run's history, in the order it was reviewed: one per review by a
 * person or an automated reviewer. The ledger refuses a review recorded as the agent's, since
 * the agent can't label its own work.
 * `events` is the run's history as a ledger returns it, in seq order.
 */
export function casesOf(events: readonly StoredEvent[]): LabeledCase[] {
  const [start] = events;
  if (start?.type !== "run_started") return [];
  return events.filter(isReview).map((review) => {
    const before = events.filter((event) => event.seq < review.seq);
    const agentOffer = before.findLast(
      (event): event is StoredEventOf<"offer_made"> =>
        event.type === "offer_made" && event.by.kind === "agent",
    );
    const settlement = events.find(
      (event): event is StoredEventOf<"settled"> =>
        event.type === "settled" && event.via.type === "reviewed" && event.via.seq === review.seq,
    );
    const settledOffer =
      settlement &&
      events.find(
        (event): event is StoredEventOf<"offer_made"> =>
          event.type === "offer_made" && event.seq === settlement.offerSeq,
      );
    const agentValues = agentOffer?.draft.values ?? {};
    const agentOffers = before.filter(
      (event): event is StoredEventOf<"offer_made"> =>
        event.type === "offer_made" && event.by.kind === "agent",
    );
    const refill = before.findLast(
      (event): event is StoredEventOf<"upstream_changed"> => event.type === "upstream_changed",
    );
    return labeledCaseSchema.parse({
      runId: start.runId,
      population: start.population,
      contract: start.contract,
      input: refill?.input ?? start.input,
      ...((refill?.upstream ?? start.upstream) && {
        upstream: refill?.upstream ?? start.upstream,
      }),
      startedAt: start.at,
      lookups: before
        .filter((event) => event.type === "lookup_called")
        .map(({ lookup, args, result }) => ({ lookup, args, result })),
      reviewSeq: review.seq,
      reviewedAt: review.at,
      ...(agentOffer && { agentOfferSeq: agentOffer.seq }),
      agentValues,
      agentCitations: agentOffer?.draft.citations ?? {},
      supplied: agentOffers.flatMap((offer) =>
        offer.supplied.map(({ sourceId, content }) => ({ sourceId, content })),
      ),
      ...(settlement && { acceptedValues: settlement.values }),
      ...(settledOffer && { acceptedCitations: settledOffer.draft.citations }),
      changedFields: settlement ? changedFields(agentValues, settlement.values) : [],
      action: review.action,
      reviewer: { ...review.by },
      verdicts: review.verdicts,
      changes: review.changes,
      ...(review.override && { overrideReason: review.override.reason }),
      ...(review.reason !== undefined && { rejectReason: review.reason }),
    });
  });
}

/**
 * Every source a case's run could cite by its review, as validation saw them: its upstream runs'
 * values, its successful lookups, and the text the agent supplied. Judging or scoring a case
 * again offline starts from these.
 */
export function sourcesOfCase(
  labeled: Pick<LabeledCase, "upstream" | "lookups" | "supplied">,
): Source[] {
  return [
    ...(labeled.upstream ?? []).map(
      ({ sourceId, dependency, runId, values }): Source => ({
        id: sourceId,
        kind: "upstream",
        dependency,
        runId,
        content: values,
      }),
    ),
    ...labeled.lookups.flatMap(({ lookup, args, result }): Source[] =>
      result.ok
        ? [{ id: result.sourceId, kind: "lookup", lookup, args, content: result.content }]
        : [],
    ),
    ...labeled.supplied.map(
      ({ sourceId, content }): Source => ({ id: sourceId, kind: "supplied", content }),
    ),
  ];
}

function isReview(event: StoredEvent): event is StoredEventOf<"reviewed"> {
  return event.type === "reviewed";
}

/** Compared as canonical JSON, so key order inside a value never counts as a change. */
function changedFields(
  agent: Readonly<Record<string, unknown>>,
  accepted: Readonly<Record<string, unknown>>,
): string[] {
  const fields = new Set([...Object.keys(agent), ...Object.keys(accepted)]);
  return [...fields]
    .filter((field) => canonicalJson(agent[field]) !== canonicalJson(accepted[field]))
    .sort();
}
