import { canonicalJson } from "../contract/index.ts";
import type { ChangeKinds } from "./types.ts";

/** One reviewer's change to one field, as the ledger keeps it. */
export interface FieldChange {
  readonly before?: unknown;
  readonly after: unknown;
}

export interface ChangeTally {
  number: { count: number; deltas: number[] };
  text: { count: number; charsChanged: number[] };
  list: { count: number; added: number; removed: number };
  filled: number;
  other: number;
}

export function emptyTally(): ChangeTally {
  return {
    number: { count: 0, deltas: [] },
    text: { count: 0, charsChanged: [] },
    list: { count: 0, added: 0, removed: 0 },
    filled: 0,
    other: 0,
  };
}

/**
 * Adds one change to the tally by the kind of value both sides hold. A side that is absent was
 * left out by the agent, so the reviewer filled it; sides of different kinds count as other.
 */
export function tallyChange(tally: ChangeTally, change: FieldChange): void {
  const { before, after } = change;
  if (!("before" in change) || before === undefined) {
    tally.filled += 1;
  } else if (typeof before === "number" && typeof after === "number") {
    tally.number.count += 1;
    tally.number.deltas.push(after - before);
  } else if (typeof before === "string" && typeof after === "string") {
    tally.text.count += 1;
    tally.text.charsChanged.push(editDistance(before, after));
  } else if (Array.isArray(before) && Array.isArray(after)) {
    const { added, removed } = listDiff(before, after);
    tally.list.count += 1;
    tally.list.added += added;
    tally.list.removed += removed;
  } else {
    tally.other += 1;
  }
}

export function frozenTally(tally: ChangeTally): ChangeKinds {
  return {
    number: { count: tally.number.count, deltas: [...tally.number.deltas] },
    text: { count: tally.text.count, charsChanged: [...tally.text.charsChanged] },
    list: { ...tally.list },
    filled: tally.filled,
    other: tally.other,
  };
}

/**
 * Levenshtein distance over code points, so a character outside the basic plane counts once.
 * Two rows are enough, since each row reads only the one above it.
 */
export function editDistance(a: string, b: string): number {
  const left = [...a];
  const right = [...b];
  let previous = Array.from({ length: right.length + 1 }, (_, j) => j);
  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    for (let j = 1; j <= right.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (left[i - 1] === right[j - 1] ? 0 : 1);
      current.push(Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution));
    }
    previous = current;
  }
  return previous[right.length] ?? 0;
}

/**
 * Items added and removed between two lists, compared as multisets of canonical JSON: an item
 * that only moved isn't a change, and a duplicate added counts once more.
 */
export function listDiff(
  before: readonly unknown[],
  after: readonly unknown[],
): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const item of before) {
    const key = canonicalJson(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const item of after) {
    const key = canonicalJson(item);
    counts.set(key, (counts.get(key) ?? 0) - 1);
  }
  let added = 0;
  let removed = 0;
  for (const balance of counts.values()) {
    if (balance > 0) removed += balance;
    else added -= balance;
  }
  return { added, removed };
}
