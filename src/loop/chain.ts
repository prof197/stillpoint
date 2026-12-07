import { canonicalJson } from "../contract/index.ts";
import type { StoredEventOf, UpstreamLink } from "../ledger/index.ts";
import { currentValidation, isStale, latestOffer, type RunState } from "./state.ts";

type Start = StoredEventOf<"run_started">;

/**
 * The runs linked to `runId` by links that didn't wait for settlement, upstream or downstream,
 * this one included, in the order they started. A refill keeps a link's run, so the links each
 * run started with are enough to work the chain out from the ledger alone.
 */
export function chainOf(starts: readonly Start[], runId: string): string[] {
  const neighbors = new Map<string, Set<string>>();
  const join = (a: string, b: string) => {
    let set = neighbors.get(a);
    if (set === undefined) {
      set = new Set();
      neighbors.set(a, set);
    }
    set.add(b);
  };
  for (const start of starts) {
    for (const link of start.upstream ?? []) {
      if (link.requirePriorSettlement) continue;
      join(start.runId, link.runId);
      join(link.runId, start.runId);
    }
  }
  const seen = new Set([runId]);
  const queue = [runId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const other of neighbors.get(next) ?? []) {
      if (seen.has(other)) continue;
      seen.add(other);
      queue.push(other);
    }
  }
  return starts.map((start) => start.runId).filter((id) => seen.has(id));
}

/**
 * Runs whose input reads `runId` through a link that didn't wait for settlement, in the order
 * they started: the runs a change to its values refills.
 */
export function downstreamOf(starts: readonly Start[], runId: string): Start[] {
  return starts.filter((start) =>
    (start.upstream ?? []).some((link) => link.runId === runId && !link.requirePriorSettlement),
  );
}

/** Every run downstream of `runId` in its chain, however far, in the order they started. */
export function allDownstreamOf(starts: readonly Start[], runId: string): string[] {
  const found = new Set<string>();
  const queue = [runId];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const start of downstreamOf(starts, next)) {
      if (found.has(start.runId)) continue;
      found.add(start.runId);
      queue.push(start.runId);
    }
  }
  return starts.map((start) => start.runId).filter((id) => found.has(id));
}

/**
 * Where one run of a chain stands toward the chain's settlement:
 * - `settled` or `rejected`: out of it;
 * - `agent`: open, waiting for its agent to offer and submit, `stale` once a refill sent it back;
 * - `person`: waiting for a person's decision on its latest draft;
 * - `blocker`: a person's correction covers its latest draft, but a blocker or a gap stands
 *   without an override;
 * - `decided`: a person's approval or correction covers its latest draft, and nothing stands;
 * - `held`: its latest submit was clean at auto, so it needs no person, and it went to review
 *   only to settle with the chain.
 */
export type Standing =
  | { readonly kind: "settled" | "rejected" }
  | { readonly kind: "agent"; readonly stale: boolean }
  | { readonly kind: "person" | "blocker" }
  | { readonly kind: "decided"; readonly review: StoredEventOf<"reviewed"> }
  | { readonly kind: "held"; readonly submit: StoredEventOf<"submitted"> };

export function standingOf(state: RunState): Standing {
  switch (state.status) {
    case "settled":
    case "rejected":
      return { kind: state.status };
    case "open":
      return { kind: "agent", stale: isStale(state) };
    case "review":
      break;
  }
  const offer = latestOffer(state);
  // Nothing before the latest refill covers the run: its input changed under it.
  const since = state.refill?.seq ?? 0;
  const review = state.events.findLast(
    (event): event is StoredEventOf<"reviewed"> =>
      event.type === "reviewed" &&
      event.action !== "reject" &&
      event.seq > since &&
      offer !== undefined &&
      event.offerSeq === offer.seq,
  );
  if (review !== undefined && offer !== undefined) {
    const { findings, missing } = currentValidation(state, offer);
    const stands = missing.length > 0 || findings.some((finding) => finding.severity === "blocker");
    return stands && review.override === undefined
      ? { kind: "blocker" }
      : { kind: "decided", review };
  }
  const submit = state.lastSubmit;
  if (
    submit !== undefined &&
    submit.seq > since &&
    submit.offerSeq !== undefined &&
    submit.offerSeq === offer?.seq &&
    isHeldForChain(submit)
  ) {
    return { kind: "held", submit };
  }
  return { kind: "person" };
}

/** A submit that would have settled at auto, sent to review only to settle with its chain. */
export function isHeldForChain(submit: StoredEventOf<"submitted">): boolean {
  return (
    submit.result === "review" &&
    submit.reasons.length > 0 &&
    submit.reasons.every((reason) => reason.kind === "chain")
  );
}

/** Whether a standing lets the chain settle: nothing more is needed from the run. */
export function isReady(standing: Standing): boolean {
  return standing.kind === "decided" || standing.kind === "held";
}

/** Whether a standing keeps the run in the chain's settlement. */
export function isOut(standing: Standing): boolean {
  return standing.kind === "settled" || standing.kind === "rejected";
}

/** The values of the fields a link reads, from a draft that holds every one; else undefined. */
export function readValues(
  values: Readonly<Record<string, unknown>>,
  fields: readonly string[],
): Record<string, unknown> | undefined {
  const read: Record<string, unknown> = {};
  for (const field of fields) {
    if (!Object.hasOwn(values, field)) return undefined;
    read[field] = values[field];
  }
  return read;
}

/**
 * The fields of a link whose values differ from the upstream run's draft, or none when they
 * agree or the draft lacks one: a draft that lacks a field the link reads can't fill it again.
 */
export function changedFields(link: UpstreamLink, values: Readonly<Record<string, unknown>>) {
  const fields = Object.keys(link.values);
  const now = readValues(values, fields);
  if (now === undefined) return [];
  return fields.filter((field) => canonicalJson(now[field]) !== canonicalJson(link.values[field]));
}

/**
 * The input a run's links fill: the caller's own keys as the run has them, and each
 * dependency's key from its links, a list in the order named for one that takes many.
 */
export function fillInput(
  own: Readonly<Record<string, unknown>>,
  links: readonly UpstreamLink[],
  many: (dependency: string) => boolean,
): Record<string, unknown> {
  const input: Record<string, unknown> = { ...own };
  for (const dependency of new Set(links.map((link) => link.dependency))) {
    const values = links.filter((link) => link.dependency === dependency).map((l) => l.values);
    input[dependency] = many(dependency) ? values : values[0];
  }
  return input;
}
