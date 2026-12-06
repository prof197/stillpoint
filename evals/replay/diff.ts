import { canonicalJson } from "stillpoint";

/**
 * Items of `a` that `b` doesn't hold, counted as a multiset by canonical JSON: a finding that
 * fires twice where it once fired once is a change, and key order inside an item never is.
 */
export function difference<T>(a: readonly T[], b: readonly T[]): T[] {
  const left = new Map<string, number>();
  for (const item of b) {
    const key = canonicalJson(item);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return a.filter((item) => {
    const key = canonicalJson(item);
    const count = left.get(key) ?? 0;
    if (count === 0) return true;
    left.set(key, count - 1);
    return false;
  });
}

/** The same items, in any order. */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && difference(a, b).length === 0;
}

/** A finding's paths as the loop names them: `balances.alpha, transfers`. */
export function pathOf(path: readonly string[]): string {
  return path.join(", ");
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
