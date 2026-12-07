import type { Source } from "../contract/index.ts";
import type { StoredEvent, StoredEventOf, StoredFinding, UpstreamLink } from "../ledger/index.ts";
import type { RunStatus } from "./api.ts";

/**
 * A run as its history says it stands. The loop keeps no state of its own: every call reads the
 * run's events and folds them, so a loop restarted over the same ledger picks up where it was.
 */
export interface RunState {
  readonly events: readonly StoredEvent[];
  readonly start: StoredEventOf<"run_started">;
  readonly status: RunStatus;
  /**
   * The run's input as it stands: as it started, or as it was filled again after a person
   * corrected a field an upstream run gave it.
   */
  readonly input: unknown;
  /** The upstream runs the input is filled from, as the input stands; none for most runs. */
  readonly upstream: readonly UpstreamLink[];
  /**
   * Every source the run can cite: its upstream runs' values first, then every successful lookup
   * and every supplied text, in the order they were recorded.
   */
  readonly sources: readonly Source[];
  /** Every offer, the agent's and any person's correction, oldest first. */
  readonly offers: readonly StoredEventOf<"offer_made">[];
  readonly lastSubmit: StoredEventOf<"submitted"> | undefined;
  /** Submits that were blocked, the one that exhausted the run included. */
  readonly blockedSubmits: number;
  /**
   * Every flag the run was sent back to revise against, from its submits' revise reasons, oldest
   * first and each once.
   */
  readonly revised: readonly StoredFinding[];
  readonly settled: StoredEventOf<"settled"> | undefined;
}

/** Folds a run's events; undefined when the run never started. */
export function foldRun(events: readonly StoredEvent[]): RunState | undefined {
  const [first] = events;
  if (first?.type !== "run_started") return undefined;
  let status: RunStatus = "open";
  let input: unknown = first.input;
  let upstream: readonly UpstreamLink[] = first.upstream ?? [];
  // Upstream sources lead, and a refill replaces them where they stand.
  const sources: Source[] = upstream.map(upstreamSource);
  const offers: StoredEventOf<"offer_made">[] = [];
  let lastSubmit: StoredEventOf<"submitted"> | undefined;
  let blockedSubmits = 0;
  const revised = new Map<string, StoredFinding>();
  let settled: StoredEventOf<"settled"> | undefined;

  for (const event of events) {
    switch (event.type) {
      case "lookup_called":
        if (event.result.ok) {
          sources.push({
            id: event.result.sourceId,
            kind: "lookup",
            lookup: event.lookup,
            args: event.args,
            content: event.result.content,
          });
        }
        break;
      case "offer_made":
        offers.push(event);
        for (const { sourceId, content } of event.supplied) {
          sources.push({ id: sourceId, kind: "supplied", content });
        }
        break;
      case "submitted":
        lastSubmit = event;
        if (isBlockedSubmit(event)) blockedSubmits += 1;
        for (const reason of event.reasons) {
          // The same flag firing at two submits is one thing for a person to look at.
          if (reason.kind === "revise") revised.set(JSON.stringify(reason.finding), reason.finding);
        }
        if (event.result === "review") status = "review";
        break;
      case "reviewed":
        if (event.action === "reject") status = "rejected";
        break;
      case "settled":
        settled = event;
        status = "settled";
        break;
      case "upstream_changed":
        sources.splice(0, upstream.length, ...event.upstream.map(upstreamSource));
        upstream = event.upstream;
        input = event.input;
        break;
      case "run_started":
      case "offer_refused":
      case "judged":
      case "act_approved":
      case "act_performed":
        break;
    }
  }
  return {
    events,
    start: first,
    status,
    input,
    upstream,
    sources,
    offers,
    lastSubmit,
    blockedSubmits,
    revised: [...revised.values()],
    settled,
  };
}

function upstreamSource(link: UpstreamLink): Source {
  return {
    id: link.sourceId,
    kind: "upstream",
    dependency: link.dependency,
    runId: link.runId,
    content: link.values,
  };
}

/**
 * The sources recorded up to an event, the ones an offer there was validated against: a lookup
 * made after an offer doesn't change what the offer was judged on.
 */
export function sourcesAt(state: RunState, seq: number): readonly Source[] {
  return foldRun(state.events.filter((event) => event.seq <= seq))?.sources ?? [];
}

/**
 * A submit counts toward the limit when it was blocked, including the one that reached the
 * limit and went to review for exhaustion instead.
 */
export function isBlockedSubmit(event: StoredEventOf<"submitted">): boolean {
  return event.result === "blocked" || event.reasons.some((reason) => reason.kind === "exhausted");
}

/** The latest offer, by the agent or by a person correcting the draft. */
export function latestOffer(state: RunState): StoredEventOf<"offer_made"> | undefined {
  return state.offers.at(-1);
}
