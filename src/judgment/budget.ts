import type { JudgmentReply, JudgmentSource } from "../contract/index.ts";
import { type CallOptions, judgmentWorstCase } from "./live.ts";

/** A judgment source held to a spending limit, and what has gone through it. */
export interface LimitedJudgment {
  readonly source: JudgmentSource;
  /** What the calls let through have spent, in US dollars at list price. */
  spentUsd(): number;
  /** How many calls it let through, and how many it refused for the limit. */
  calls(): { readonly sent: number; readonly refused: number };
}

/**
 * Holds the calls a judgment source makes to a limit in US dollars, enforced before each call:
 * a call whose worst case, from the very body it would send, could take what's spent past the
 * limit is refused and never sent. Calls under way hold their worst case until they return, so
 * two at once can't both slip under. Wrap only what costs money, behind the cache, so a cached
 * answer is never refused. The worst case is worked out with the same options the live source
 * is built with, so the two agree on the body and the price.
 */
export function limitSpending(
  source: JudgmentSource,
  options: CallOptions & { readonly maxUsd: number },
): LimitedJudgment {
  const { maxUsd, ...call } = options;
  if (!Number.isFinite(maxUsd) || maxUsd < 0) {
    throw new Error(`A spending limit is a number of US dollars, not ${maxUsd}`);
  }
  let spent = 0;
  let held = 0;
  let sent = 0;
  let refused = 0;
  return {
    source: async (request): Promise<JudgmentReply> => {
      const bound = judgmentWorstCase(request, call);
      if (!bound.ok) return { ok: false, error: bound.error, costUsd: 0 };
      const worst = bound.worst.costUsd;
      if (spent + held + worst > maxUsd) {
        refused += 1;
        return {
          ok: false,
          error: `Not sent: its worst case, ${usd(worst)}, could take the spend past the limit of ${usd(maxUsd)} (${usd(spent)} spent)`,
          costUsd: 0,
        };
      }
      held += worst;
      sent += 1;
      try {
        const reply = await source(request);
        spent += reply.costUsd;
        return reply;
      } finally {
        held -= worst;
      }
    },
    spentUsd: () => spent,
    calls: () => ({ sent, refused }),
  };
}

/** One request a dry run found no answers for, with what asking for them could cost at worst. */
export type EstimatedRequest =
  | { readonly key: string; readonly ok: true; readonly worstUsd: number }
  | { readonly key: string; readonly ok: false; readonly error: string };

export const DRY_RUN = "A dry run asks no model";

/**
 * A judgment source for a dry run: it answers nothing and calls nothing, and keeps each request
 * put to it, once per key, with its worst case from the body a live call would send. An
 * unpriced model or an unknown provider is kept as an error, never guessed at.
 */
export function estimatingJudgment(options: CallOptions = {}): {
  readonly source: JudgmentSource;
  requests(): readonly EstimatedRequest[];
} {
  const byKey = new Map<string, EstimatedRequest>();
  return {
    source: async (request) => {
      if (!byKey.has(request.key)) {
        const bound = judgmentWorstCase(request, options);
        byKey.set(
          request.key,
          bound.ok
            ? { key: request.key, ok: true, worstUsd: bound.worst.costUsd }
            : { key: request.key, ok: false, error: bound.error },
        );
      }
      return { ok: false, error: DRY_RUN, costUsd: 0 };
    },
    requests: () => [...byKey.values()],
  };
}

/** What a dry run's requests could cost: how many calls, at the worst a call could cost. */
export interface JudgmentEstimate {
  /** The requests found without answers. */
  readonly requests: number;
  /** The calls they may take: each request's, times the calls one run may make. */
  readonly calls: number;
  /** The highest worst case of one call among them, in US dollars. */
  readonly worstPerCallUsd: number;
  /** Calls times the worst per call: what the limit should allow for all of them. */
  readonly worstUsd: number;
  /** Why some requests can't be costed: an unpriced model, an unknown provider. */
  readonly problems: readonly string[];
}

/**
 * The estimate from a dry run's requests: each may take `callsPerRequest` calls, as a run whose
 * judgment can send work back to its fulfiller asks again after each revision, up to its try
 * limit; each call is costed at the highest worst case found, since a revised draft's body can
 * be longer than the first one's.
 */
export function judgmentEstimate(
  requests: readonly EstimatedRequest[],
  callsPerRequest = 1,
): JudgmentEstimate {
  const priced = requests.flatMap((request) => (request.ok ? [request.worstUsd] : []));
  const worstPerCallUsd = priced.length === 0 ? 0 : Math.max(...priced);
  const calls = requests.length * callsPerRequest;
  return {
    requests: requests.length,
    calls,
    worstPerCallUsd,
    worstUsd: calls * worstPerCallUsd,
    problems: [...new Set(requests.flatMap((request) => (request.ok ? [] : [request.error])))],
  };
}

function usd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}
