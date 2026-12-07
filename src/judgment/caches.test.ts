import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { JudgmentReply, JudgmentRequest } from "../contract/index.ts";
import type { CachedAnswers, JudgmentCache } from "./cache.ts";
import { fileCache, memoryCache, readCacheFile } from "./caches.ts";
import { cachedSource, LIVE_JUDGMENT_OFF } from "./source.ts";

const answerOf = (schema: z.ZodType) => {
  const { $schema: _, ...answer } = z.toJSONSchema(schema);
  return answer;
};

const request: JudgmentRequest = {
  model: { provider: "anthropic", id: "model-a" },
  questions: [
    { id: "thanks", ask: "Does it thank them?", answer: answerOf(z.boolean()) },
    { id: "register", ask: "How formal?", answer: answerOf(z.enum(["formal", "warm"])) },
  ],
  values: { note: "Thanks." },
  sources: [],
  key: "a".repeat(64),
};

const entry = (overrides: Partial<CachedAnswers> = {}): CachedAnswers => ({
  key: request.key,
  model: { provider: "anthropic", id: "model-a" },
  answers: { thanks: true, register: "warm" },
  costUsd: 0.01,
  at: "2026-12-01T00:00:00.000Z",
  ...overrides,
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-answers-"));
  dirs.push(dir);
  return join(dir, "nested", "answers.jsonl");
}

describe.each([
  ["the memory cache", () => memoryCache()],
  ["the file cache", () => fileCache(tempFile())],
])("%s", (_, make) => {
  it("finds nothing for a key it was never given", async () => {
    expect(await make().get(request.key)).toBeUndefined();
  });

  it("keeps the first answers for a key", async () => {
    const cache = make();
    await cache.put(entry());
    await cache.put(entry({ answers: { thanks: false, register: "formal" } }));
    expect(await cache.get(request.key)).toEqual(entry());
  });

  it("refuses an entry that isn't cached answers", async () => {
    await expect(make().put(entry({ key: "not-a-hash" }))).rejects.toThrow();
  });
});

describe("the file cache", () => {
  it("appends one line per key, and a missing file is empty", async () => {
    const path = tempFile();
    expect(readCacheFile(path).size).toBe(0);
    const cache = fileCache(path);
    await cache.put(entry());
    await cache.put(entry({ costUsd: 0.5 }));
    await cache.put(entry({ key: "b".repeat(64) }));
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines.map((line) => JSON.parse(line).key)).toEqual([request.key, "b".repeat(64)]);
  });

  it("sees what another writer appended", async () => {
    const path = tempFile();
    const reader = fileCache(path);
    expect(await reader.get(request.key)).toBeUndefined();
    await fileCache(path).put(entry());
    expect(await reader.get(request.key)).toEqual(entry());
  });

  it("names a line that doesn't parse rather than skip it", async () => {
    const path = tempFile();
    await fileCache(path).put(entry());
    writeFileSync(path, `${readFileSync(path, "utf8")}{"key":"short"}\n`);
    await expect(fileCache(path).get(request.key)).rejects.toThrow(/answers\.jsonl:2: not cached/);
    writeFileSync(path, "not json\n");
    expect(() => readCacheFile(path)).toThrow(/answers\.jsonl:1: not JSON/);
  });
});

/** A source that answers every call with `reply` and counts the calls. */
function counting(reply: JudgmentReply) {
  const calls: JudgmentRequest[] = [];
  return {
    calls,
    call: async (asked: JudgmentRequest) => {
      calls.push(asked);
      return reply;
    },
  };
}

const live: JudgmentReply = {
  ok: true,
  answers: { thanks: false, register: "formal" },
  cached: false,
  costUsd: 0.02,
};
const now = () => "2026-12-06T12:00:00.000Z";

describe("a cached source", () => {
  it("answers a hit from the cache, at no cost and without a call", async () => {
    const { call, calls } = counting(live);
    const source = cachedSource(memoryCache([entry()]), call);
    expect(await source(request)).toEqual({
      ok: true,
      answers: { thanks: true, register: "warm" },
      cached: true,
      costUsd: 0,
    });
    expect(calls).toEqual([]);
  });

  it("asks the call on a miss and keeps its answers", async () => {
    const cache = memoryCache();
    const { call, calls } = counting(live);
    const source = cachedSource(cache, call, { now });
    expect(await source(request)).toEqual(live);
    expect(await cache.get(request.key)).toEqual({
      key: request.key,
      model: request.model,
      answers: live.ok ? live.answers : {},
      costUsd: 0.02,
      at: now(),
    });
    expect((await source(request)).ok && calls.length).toBe(1);
  });

  it("fails a miss without a call, so the run goes to a person", async () => {
    expect(await cachedSource(memoryCache())(request)).toEqual({
      ok: false,
      error: LIVE_JUDGMENT_OFF,
      costUsd: 0,
    });
    expect(LIVE_JUDGMENT_OFF).toBe("No cached answers for this request, and live judgment is off");
  });

  it("keeps nothing from a call that failed", async () => {
    const cache = memoryCache();
    const failed: JudgmentReply = { ok: false, error: "overloaded", costUsd: 0 };
    expect(await cachedSource(cache, counting(failed).call)(request)).toEqual(failed);
    expect(await cache.get(request.key)).toBeUndefined();
  });

  it("refuses a call's answers that don't match the questions, and keeps them out", async () => {
    const cache = memoryCache();
    const odd: JudgmentReply = { ...live, answers: { thanks: "maybe" } } as JudgmentReply;
    const reply = await cachedSource(cache, counting(odd).call)(request);
    expect(reply).toEqual({
      ok: false,
      error: expect.stringMatching(/don't match the request's questions/),
      costUsd: 0.02,
    });
    expect(await cache.get(request.key)).toBeUndefined();
  });

  it("refuses cached answers that no longer match the questions, never using them", async () => {
    const { call, calls } = counting(live);
    const stale = entry({ answers: { thanks: true, register: "casual" } });
    const reply = await cachedSource(memoryCache([stale]), call)(request);
    expect(reply).toEqual({
      ok: false,
      error: expect.stringMatching(/cached answers for this request don't match its questions/),
      costUsd: 0,
    });
    expect(calls).toEqual([]);
  });

  it("refuses cached answers another model gave", async () => {
    const other = entry({ model: { provider: "anthropic", id: "model-b" } });
    const reply = await cachedSource(memoryCache([other]))(request);
    expect(reply).toMatchObject({ ok: false, error: expect.stringMatching(/came from/) });
  });

  it("fails, rather than throws, when the cache can't be read", async () => {
    const broken: JudgmentCache = {
      get: async () => {
        throw new Error("answers.jsonl:3: not JSON");
      },
      put: async () => {},
    };
    expect(await cachedSource(broken)(request)).toEqual({
      ok: false,
      error: "The answer cache can't be read: answers.jsonl:3: not JSON",
      costUsd: 0,
    });
  });

  it("still gives paid-for answers when keeping them fails", async () => {
    const full: JudgmentCache = {
      get: async () => undefined,
      put: async () => {
        throw new Error("disk full");
      },
    };
    expect(await cachedSource(full, counting(live).call)(request)).toEqual(live);
  });
});
