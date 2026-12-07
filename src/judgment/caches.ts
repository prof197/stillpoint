import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { type CachedAnswers, cachedAnswersSchema, type JudgmentCache } from "./cache.ts";

/** A cache held in memory, for tests and for a process that keeps nothing between runs. */
export function memoryCache(entries: readonly CachedAnswers[] = []): JudgmentCache {
  const byKey = new Map<string, CachedAnswers>();
  const keep = (entry: CachedAnswers) => {
    const parsed = cachedAnswersSchema.parse(entry);
    if (!byKey.has(parsed.key)) byKey.set(parsed.key, parsed);
  };
  for (const entry of entries) keep(entry);
  return {
    get: async (key) => byKey.get(key),
    put: async (entry) => keep(entry),
  };
}

/**
 * Every entry in a cache file, one `CachedAnswers` per line, the first for each key winning. A
 * missing file is an empty cache. A line that doesn't parse is an error naming it, never
 * skipped: a cache that quietly lost an entry would send its request to a model again, and one
 * that quietly kept a malformed one would answer with it.
 */
export function readCacheFile(path: string): Map<string, CachedAnswers> {
  const byKey = new Map<string, CachedAnswers>();
  if (!existsSync(path)) return byKey;
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line.trim() === "") return;
    let data: unknown;
    try {
      data = JSON.parse(line);
    } catch {
      throw new Error(`${path}:${index + 1}: not JSON`);
    }
    const parsed = cachedAnswersSchema.safeParse(data);
    if (!parsed.success) {
      throw new Error(`${path}:${index + 1}: not cached answers: ${parsed.error.message}`);
    }
    if (!byKey.has(parsed.data.key)) byKey.set(parsed.data.key, parsed.data);
  });
  return byKey;
}

/**
 * A cache kept in an append-only JSONL file, committed beside the runs it answers so replay and
 * CI find the same answers without a key. The file is read again on every get and put, so two
 * processes appending to it, or an edit between runs, are seen; a put for a key already there
 * changes nothing, so a line once written is never rewritten.
 */
export function fileCache(path: string): JudgmentCache {
  return {
    get: async (key) => readCacheFile(path).get(key),
    put: async (entry) => {
      const parsed = cachedAnswersSchema.parse(entry);
      if (readCacheFile(path).has(parsed.key)) return;
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, `${JSON.stringify(parsed)}\n`);
    },
  };
}
