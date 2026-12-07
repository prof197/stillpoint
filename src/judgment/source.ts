import type { JudgmentReply, JudgmentSource } from "../contract/index.ts";
import { messageOf, parseAnswers } from "./answers.ts";
import type { CachedAnswers, JudgmentCache } from "./cache.ts";

export const LIVE_JUDGMENT_OFF = "No cached answers for this request, and live judgment is off";

export interface CachedSourceOptions {
  /** The instant a call's answers are kept at, ISO 8601; the clock by default. */
  readonly now?: () => string;
}

/**
 * A judgment source that answers from the cache first. A hit costs nothing; a miss asks `call`,
 * when there is one, and keeps its answers; a miss without one is a failed judgment, which sends
 * the run to a person. Answers are held to the request's questions on the way in and on the
 * way out, so a cache line that no longer fits its questions is an error, never quietly used.
 */
export function cachedSource(
  cache: JudgmentCache,
  call?: JudgmentSource,
  options: CachedSourceOptions = {},
): JudgmentSource {
  const now = options.now ?? (() => new Date().toISOString());
  return async (request): Promise<JudgmentReply> => {
    let hit: Awaited<ReturnType<JudgmentCache["get"]>>;
    try {
      hit = await cache.get(request.key);
    } catch (error) {
      return {
        ok: false,
        error: `The answer cache can't be read: ${messageOf(error)}`,
        costUsd: 0,
      };
    }
    if (hit !== undefined) {
      if (hit.model.provider !== request.model.provider || hit.model.id !== request.model.id) {
        return {
          ok: false,
          error: `The cached answers for this request came from ${hit.model.provider}/${hit.model.id}, not ${request.model.provider}/${request.model.id}`,
          costUsd: 0,
        };
      }
      const parsed = parseAnswers(request.questions, hit.answers);
      if (!parsed.ok) {
        return {
          ok: false,
          error: `The cached answers for this request don't match its questions: ${parsed.error}`,
          costUsd: 0,
        };
      }
      return { ok: true, answers: parsed.answers, cached: true, costUsd: 0 };
    }
    if (call === undefined) return { ok: false, error: LIVE_JUDGMENT_OFF, costUsd: 0 };

    const reply = await call(request);
    if (!reply.ok || reply.cached) return reply;
    const parsed = parseAnswers(request.questions, reply.answers);
    if (!parsed.ok) {
      return {
        ok: false,
        error: `The answers don't match the request's questions: ${parsed.error}`,
        costUsd: reply.costUsd,
      };
    }
    try {
      await cache.put({
        key: request.key,
        model: { provider: request.model.provider, id: request.model.id },
        // Parsed against JSON Schemas, so the answers are JSON.
        answers: parsed.answers as CachedAnswers["answers"],
        costUsd: reply.costUsd,
        at: now(),
      });
    } catch {
      // The answers were paid for and are good, so the run still gets them; the loop records
      // them in the run's judged event, which replay reads as well as the cache.
    }
    return { ...reply, answers: parsed.answers };
  };
}
