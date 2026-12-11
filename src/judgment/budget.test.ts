import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { JudgmentRequest, JudgmentSource } from "../contract/index.ts";
import { DRY_RUN, estimatingJudgment, judgmentEstimate, limitSpending } from "./budget.ts";
import { memoryCache } from "./caches.ts";
import { judgmentWorstCase, liveJudgment } from "./live.ts";
import { cachedSource } from "./source.ts";

const answerOf = (schema: z.ZodType) => {
  const { $schema: _, ...answer } = z.toJSONSchema(schema);
  return answer;
};

/** A request about one note, its key standing for the note. */
function requestFor(note: string, key: string): JudgmentRequest {
  return {
    model: { provider: "anthropic", id: "claude-sonnet-5-5" },
    questions: [{ id: "warm", ask: "Does the note read warm?", answer: answerOf(z.boolean()) }],
    values: { note },
    sources: [],
    key,
  };
}

const first = requestFor("Thank you, Sample Person.", "a".repeat(64));
const second = requestFor("Thanks again, Sample Person.", "b".repeat(64));

function worstOf(request: JudgmentRequest): number {
  const bound = judgmentWorstCase(request);
  if (!bound.ok) throw new Error(bound.error);
  return bound.worst.costUsd;
}

/** A source that answers every call, billing `costUsd`, and counts its calls. */
function counting(costUsd: number) {
  let calls = 0;
  const source: JudgmentSource = async () => {
    calls += 1;
    return { ok: true, answers: { warm: true }, cached: false, costUsd };
  };
  return { source, calls: () => calls };
}

describe("limitSpending", () => {
  it("sends a call only while its worst case fits under the limit, counting what each spent", async () => {
    const worst = worstOf(first);
    const inner = counting(worst / 4);
    // Room for two calls only because each spends a quarter of its worst case: the limit counts
    // what was spent, and holds back only what's still to come.
    const limited = limitSpending(inner.source, { maxUsd: worst * 1.3 });

    expect(await limited.source(first)).toMatchObject({ ok: true, costUsd: worst / 4 });
    expect(await limited.source(second)).toMatchObject({ ok: true });
    expect(limited.spentUsd()).toBeCloseTo(worst / 2);
    const refused = await limited.source(first);
    expect(refused).toMatchObject({
      ok: false,
      costUsd: 0,
      error: expect.stringMatching(
        /^Not sent: its worst case, \$0\.\d{4}, could take the spend past the limit of \$0\.\d{4} \(\$0\.\d{4} spent\)$/,
      ),
    });
    expect(inner.calls()).toBe(2);
    expect(limited.calls()).toEqual({ sent: 2, refused: 1 });
  });

  it("holds a call's worst case while it's under way, so two at once can't both slip under", async () => {
    const worst = worstOf(first);
    let release: () => void = () => undefined;
    const slow: JudgmentSource = () =>
      new Promise((resolve) => {
        release = () => resolve({ ok: true, answers: { warm: true }, cached: false, costUsd: 0 });
      });
    const limited = limitSpending(slow, { maxUsd: worst * 1.5 });
    const pending = limited.source(first);
    expect(await limited.source(second)).toMatchObject({ ok: false });
    release();
    expect(await pending).toMatchObject({ ok: true });
    // Released, and it spent nothing, so the next call fits again.
    expect(limited.spentUsd()).toBe(0);
  });

  it("refuses a model it can't cost, sending nothing", async () => {
    const inner = counting(0);
    const limited = limitSpending(inner.source, { maxUsd: 10 });
    const unpriced = { ...first, model: { provider: "anthropic", id: "claude-unpriced" } };
    expect(await limited.source(unpriced)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/No price for anthropic\/claude-unpriced/),
    });
    expect(inner.calls()).toBe(0);
  });

  it("refuses a limit that isn't a number of dollars", () => {
    expect(() => limitSpending(counting(0).source, { maxUsd: -1 })).toThrow(/US dollars/);
    expect(() => limitSpending(counting(0).source, { maxUsd: Number.NaN })).toThrow(/US dollars/);
  });

  it("behind a cache, never holds back an answer the cache has, and keeps what a call bought", async () => {
    const sent: unknown[] = [];
    const fetch = (async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify({ warm: true }) }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1_000, output_tokens: 100 },
        }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;
    const live = liveJudgment({ fetch, env: { ANTHROPIC_API_KEY: "test-key-not-real" } });
    const limited = limitSpending(live, { maxUsd: worstOf(first) });
    const cache = memoryCache();
    const source = cachedSource(cache, limited.source, { now: () => "2026-03-01T09:00:00Z" });

    const bought = await source(first);
    expect(bought).toMatchObject({ ok: true, cached: false });
    expect(sent).toHaveLength(1);
    expect(await cache.get(first.key)).toMatchObject({ answers: { warm: true } });
    // The limit has no room for a second call, but the cache answers without one.
    expect(await source(first)).toMatchObject({ ok: true, cached: true, costUsd: 0 });
    expect(await source(second)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Not sent/),
    });
    expect(sent).toHaveLength(1);
  });
});

describe("a dry run's estimate", () => {
  it("keeps each request once with its worst case, answering none and calling nothing", async () => {
    const dry = estimatingJudgment();
    expect(await dry.source(first)).toEqual({ ok: false, error: DRY_RUN, costUsd: 0 });
    await dry.source(first);
    await dry.source(second);
    expect(dry.requests()).toEqual([
      { key: first.key, ok: true, worstUsd: worstOf(first) },
      { key: second.key, ok: true, worstUsd: worstOf(second) },
    ]);
  });

  it("costs every call at the highest worst case, times the calls a request may take", async () => {
    const dry = estimatingJudgment();
    await dry.source(first);
    await dry.source(second);
    const highest = Math.max(worstOf(first), worstOf(second));
    expect(judgmentEstimate(dry.requests())).toEqual({
      requests: 2,
      calls: 2,
      worstPerCallUsd: highest,
      worstUsd: 2 * highest,
      problems: [],
    });
    expect(judgmentEstimate(dry.requests(), 3)).toMatchObject({ calls: 6, worstUsd: 6 * highest });
  });

  it("names a request it can't cost rather than guess", async () => {
    const dry = estimatingJudgment();
    await dry.source({ ...first, model: { provider: "elsewhere", id: "judge-1" } });
    expect(judgmentEstimate(dry.requests())).toEqual({
      requests: 1,
      calls: 1,
      worstPerCallUsd: 0,
      worstUsd: 0,
      problems: ['No judgment provider "elsewhere", which judge-1 needs'],
    });
  });
});
