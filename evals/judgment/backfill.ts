import {
  type AnyContract,
  answersFromEvents,
  type CachedAnswers,
  cachedSource,
  casesOf,
  JUDGMENT_PRICES,
  type JudgmentCache,
  type JudgmentRequest,
  type JudgmentSource,
  judgeCase,
  judgmentCostUsd,
  judgmentRequest,
  judgmentWorstCase,
  type LiveJudgmentOptions,
  liveJudgment,
  type StoredEvent,
  sourcesOfCase,
} from "stillpoint";
import type { Budget } from "../agent/budget.ts";
import { providerSchema } from "../agent/results.ts";

/** A recorded case whose judgment needs answers: which review, and its request's key. */
export interface AskedCase {
  readonly runId: string;
  readonly reviewSeq: number;
  readonly key: string;
}

/** One request to answer, and the run it was first asked for, which names its spend. */
export interface Asked {
  readonly request: JudgmentRequest;
  readonly runId: string;
}

/**
 * The judgment requests the recorded runs' cases need under `contract`, deduplicated by key in
 * the order first asked. `judgeCase` decides which cases need one, exactly as replay will: a
 * complete agent offer nothing blocked. Its own key is checked against the request built here,
 * so the backfill can never answer a request replay won't ask. A case whose run already
 * recorded answers for that key, judged live at its submit, needs none: replay reads them from
 * the run.
 */
export function requestsOf(
  contract: AnyContract,
  runs: readonly (readonly StoredEvent[])[],
): { readonly asked: readonly AskedCase[]; readonly requests: readonly Asked[] } {
  const asked: AskedCase[] = [];
  const byKey = new Map<string, Asked>();
  if (contract.judgment === undefined) return { asked, requests: [] };
  for (const events of runs) {
    const recorded = answersFromEvents(events);
    for (const labeled of casesOf(events)) {
      if (labeled.contract.name !== contract.name) continue;
      let key: string | undefined;
      judgeCase(contract, labeled, {
        answers: (asking) => {
          key = asking;
          return undefined;
        },
      });
      if (key === undefined || recorded.has(key)) continue;
      const request = judgmentRequest(
        contract,
        { values: labeled.agentValues, citations: labeled.agentCitations },
        { sources: sourcesOfCase(labeled) },
      );
      if (request.key !== key) {
        throw new Error(
          `Case ${labeled.runId}.${labeled.reviewSeq}: the request built differs from the one judgeCase asks for`,
        );
      }
      asked.push({ runId: labeled.runId, reviewSeq: labeled.reviewSeq, key });
      if (!byKey.has(key)) byKey.set(key, { request, runId: labeled.runId });
    }
  }
  return { asked, requests: [...byKey.values()] };
}

/**
 * The output tokens a judgment call typically bills, for the expected cost: the answers are a
 * few dozen tokens, and adaptive thinking on a handful of yes-or-no and choice questions about
 * a short text runs to several hundred. 1,500 is set above that, so the estimate leans high.
 */
export const TYPICAL_OUTPUT_TOKENS = 1_500;

/**
 * Input tokens are estimated as a third of the body's bytes: English and JSON run three to four
 * bytes a token, and the lower end leans the estimate high.
 */
export const BYTES_PER_INPUT_TOKEN = 3;

export interface Plan {
  readonly contract: string;
  readonly cases: number;
  readonly requests: number;
  readonly cached: number;
  readonly missing: readonly Asked[];
  /** The most the missing requests could cost, each at its body's bound and its max output. */
  readonly worstUsd: number;
  /** What they should cost, at the typical sizes above. */
  readonly expectedUsd: number;
}

/** What answering the runs' missing requests would take, without calling anything. */
export function planBackfill(
  contract: AnyContract,
  runs: readonly (readonly StoredEvent[])[],
  cachedKeys: ReadonlySet<string>,
): Plan {
  const { asked, requests } = requestsOf(contract, runs);
  const missing = requests.filter(({ request }) => !cachedKeys.has(request.key));
  let worstUsd = 0;
  let expectedUsd = 0;
  for (const { request } of missing) {
    const bound = judgmentWorstCase(request);
    if (!bound.ok) throw new Error(bound.error);
    const price = JUDGMENT_PRICES[`${request.model.provider}/${request.model.id}`];
    if (price === undefined) throw new Error(`No price for ${request.model.id}`);
    worstUsd += bound.worst.costUsd;
    expectedUsd += judgmentCostUsd(price, {
      inputTokens: Math.ceil(bound.bodyBytes / BYTES_PER_INPUT_TOKEN),
      outputTokens: TYPICAL_OUTPUT_TOKENS,
    });
  }
  return {
    contract: `${contract.name}@${contract.version}`,
    cases: asked.length,
    requests: requests.length,
    cached: requests.length - missing.length,
    missing,
    worstUsd,
    expectedUsd,
  };
}

export function formatPlan(plan: Plan): string[] {
  return [
    `${plan.contract}: ${plan.cases} recorded ${plan.cases === 1 ? "case needs" : "cases need"} judgment, ${plan.requests} distinct ${plan.requests === 1 ? "request" : "requests"}.`,
    `${plan.cached} cached, ${plan.missing.length} to answer.`,
    `Worst case $${plan.worstUsd.toFixed(4)}; expected $${plan.expectedUsd.toFixed(4)}, at ${TYPICAL_OUTPUT_TOKENS} output tokens a call and ${BYTES_PER_INPUT_TOKEN} bytes an input token.`,
  ];
}

/**
 * How the cache answered the runs' requests under `contract`, question by question: each answer
 * with the number of distinct requests that got it. This is how a reworded question's effect is
 * read from the committed cache with no key, since the cache's keys don't name a version.
 */
export function formatAnswerTally(
  contract: AnyContract,
  runs: readonly (readonly StoredEvent[])[],
  cache: ReadonlyMap<string, CachedAnswers>,
): string[] {
  const { requests } = requestsOf(contract, runs);
  const answered = requests.flatMap(({ request }) => {
    const cached = cache.get(request.key);
    return cached === undefined ? [] : [cached.answers];
  });
  const label = `${contract.name}@${contract.version}`;
  // A run that recorded its own answers, judged live at its submit, asks the cache nothing.
  const lines = [
    `${label}: the cache answers ${answered.length} of the ${requests.length} distinct requests its runs recorded no answers for.`,
  ];
  for (const question of Object.keys(contract.judgment?.questions ?? {})) {
    const counts = new Map<string, number>();
    for (const answers of answered) {
      const value = (answers as Record<string, unknown>)[question];
      const shown = value === true ? "yes" : value === false ? "no" : String(value);
      counts.set(shown, (counts.get(shown) ?? 0) + 1);
    }
    const ordered = [...counts].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }));
    const shown = ordered.map(([answer, count]) => `${answer} ×${count}`).join(", ");
    lines.push(`  ${question}: ${shown === "" ? "none" : shown}`);
  }
  return lines;
}

/**
 * Live judgment held to the agent evals' spend cap: each call's worst case is allowed by the
 * budget before it's sent, and each call is logged in its spend log under `judgment-<run id>`.
 * Once the budget refuses a call, `stopped` says why.
 */
export function budgetedJudgment(
  budget: Budget,
  options: Omit<LiveJudgmentOptions, "hold" | "spent"> = {},
): {
  readonly callFor: (runId: string) => JudgmentSource;
  readonly stopped: () => string | undefined;
} {
  let stopped: string | undefined;
  return {
    stopped: () => stopped,
    callFor: (runId) => {
      let allowedUsd: number | undefined;
      return liveJudgment({
        ...options,
        hold: (call) => {
          try {
            allowedUsd = budget.allow({
              provider: providerSchema.parse(call.model.provider),
              model: call.model.id,
              bodyBytes: call.bodyBytes,
              outputTokens: call.maxOutputTokens,
            });
          } catch (error) {
            stopped = error instanceof Error ? error.message : String(error);
            throw error;
          }
        },
        spent: (call) => {
          budget.record({
            provider: providerSchema.parse(call.model.provider),
            model: call.model.id,
            runId: `judgment-${runId}`,
            inputTokens: call.usage.inputTokens,
            outputTokens: call.usage.outputTokens,
            ...(allowedUsd === undefined ? {} : { allowedUsd }),
          });
        },
      });
    },
  };
}

export interface Answered {
  readonly answered: number;
  readonly failed: readonly { readonly runId: string; readonly error: string }[];
  readonly costUsd: number;
  /** Why the backfill stopped early, when the budget refused a call. */
  readonly stopped?: string;
}

/**
 * Answers each missing request in turn through the cache, which keeps every answer as it comes,
 * so a backfill stopped at the cap keeps what it paid for and resumes where it stopped.
 */
export async function answerMissing(
  missing: readonly Asked[],
  cache: JudgmentCache,
  judgment: ReturnType<typeof budgetedJudgment>,
  now: () => string,
): Promise<Answered> {
  let answered = 0;
  let costUsd = 0;
  const failed: { runId: string; error: string }[] = [];
  for (const { request, runId } of missing) {
    const reply = await cachedSource(cache, judgment.callFor(runId), { now })(request);
    costUsd += reply.costUsd;
    const stopped = judgment.stopped();
    if (stopped !== undefined) return { answered, failed, costUsd, stopped };
    if (reply.ok) answered += 1;
    else failed.push({ runId, error: reply.error });
  }
  return { answered, failed, costUsd };
}
