import { type AnyContract, canonicalJson, judgedFields } from "../contract/index.ts";
import type { LabeledCase, StoredFinding } from "../ledger/index.ts";
import type { Replay } from "./replay.ts";

/**
 * How a replay's values are held to a case's accepted ones, field by field: the rules qualify
 * reproduces cases by and replay scores fields by, so the two never disagree on a field.
 */

export interface FreeRules {
  /** Whole fields that are free. */
  readonly whole: ReadonlySet<string>;
  /** For a list, its free parts. */
  readonly parts: ReadonlyMap<string, ReadonlySet<string>>;
  /** Whether a missed field or part is one the judgment reads. */
  readonly judged: (path: string) => boolean;
}

export function freeRules(contract: AnyContract, free: readonly string[]): FreeRules {
  const whole = new Set<string>();
  const parts = new Map<string, Set<string>>();
  for (const path of free) {
    const [field = "", part, ...rest] = path.split(".");
    const declared = contract.fields[field];
    if (declared === undefined || rest.length > 0) {
      throw new Error(`"${path}" is neither a field of ${contract.name} nor a part of its list`);
    }
    if (part === undefined) {
      const extracted =
        declared.kind === "list"
          ? Object.values(declared.parts).some((leaf) => leaf.kind === "extracted")
          : declared.kind === "extracted";
      if (extracted) {
        throw new Error(`"${path}" holds values copied from a source, so it can't be free`);
      }
      whole.add(field);
      continue;
    }
    const leaf = declared.kind === "list" ? declared.parts[part] : undefined;
    if (leaf === undefined) {
      throw new Error(`"${path}" is neither a field of ${contract.name} nor a part of its list`);
    }
    if (leaf.kind === "extracted") {
      throw new Error(`"${path}" holds values copied from a source, so it can't be free`);
    }
    parts.set(field, (parts.get(field) ?? new Set()).add(part));
  }
  const judged = new Set(judgedFields(contract));
  return { whole, parts, judged: (path) => judged.has(path.split(".")[0] ?? "") };
}

/**
 * The fields, or free parts as `items.task`, the replay didn't reproduce, in contract order: an
 * exact field whose value differs from the accepted one, as canonical JSON; a free one given
 * when the accepted values lack it or lacking when they have it, or with a blocker or flag
 * standing at it, or judged without answers.
 */
export function differences(
  contract: AnyContract,
  accepted: Readonly<Record<string, unknown>>,
  replay: Replay,
  free: FreeRules,
): string[] {
  const values = replay.draft?.values ?? {};
  const objected = (at: (path: string) => boolean) =>
    replay.findings.some(
      (finding: StoredFinding) => finding.severity !== "info" && finding.path.some(at),
    );
  // A judged field reproduces only once the judgment has answered for the fulfiller's draft.
  const unjudged = (field: string) => free.judged(field) && !replay.judged;
  const missed: string[] = [];
  for (const field of Object.keys(contract.fields)) {
    const want = accepted[field];
    const got = values[field];
    if (free.whole.has(field)) {
      const stands = objected((path) => path === field || path.startsWith(`${field}.`));
      if ((want === undefined) !== (got === undefined) || stands || unjudged(field)) {
        missed.push(field);
      }
      continue;
    }
    const freeParts = free.parts.get(field);
    if (freeParts === undefined) {
      if (canonicalJson(want) !== canonicalJson(got)) missed.push(field);
      continue;
    }
    if (!sameItems(want, got, freeParts)) {
      missed.push(field);
      continue;
    }
    for (const part of [...freeParts].sort()) {
      // Field and part names are identifiers, so neither holds a pattern character.
      const inPart = new RegExp(`^${field}\\.\\d+\\.${part}(?:\\.|$)`);
      // A finding at the whole list may be about any part, the free ones included.
      if (objected((path) => path === field || inPart.test(path)) || unjudged(field)) {
        missed.push(`${field}.${part}`);
      }
    }
  }
  return missed;
}

/**
 * Two lists with the same items in the same order on every part but the free ones, and each free
 * part given on the same items.
 */
function sameItems(want: unknown, got: unknown, freeParts: ReadonlySet<string>): boolean {
  if (!Array.isArray(want) || !Array.isArray(got)) {
    return canonicalJson(want) === canonicalJson(got);
  }
  if (want.length !== got.length) return false;
  return want.every((item, index) => {
    const other = got[index];
    if (!isRecord(item) || !isRecord(other)) return canonicalJson(item) === canonicalJson(other);
    const keys = new Set([...Object.keys(item), ...Object.keys(other)]);
    return [...keys].every((key) =>
      freeParts.has(key)
        ? (item[key] === undefined) === (other[key] === undefined)
        : canonicalJson(item[key]) === canonicalJson(other[key]),
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** One field's automated score, as a `replay_scored` event records it. */
export type FieldScore =
  | { readonly field: string; readonly outcome: "matched" | "new" }
  | { readonly field: string; readonly outcome: "differed"; readonly accepted: AcceptedValue };

type AcceptedValue = NonNullable<LabeledCase["acceptedValues"]>[string];

/**
 * Each of the contract's fields scored against the case's accepted values, in contract order,
 * by the rules qualify reproduces by (see `differences`): `matched` where the replay reproduced
 * it, `differed` with the accepted value where it didn't, and `new` where the case accepted no
 * value and the replay gave one, as for a field a later version added: nobody has judged that
 * value, so a person must. A field neither gives matches, whatever the rules say of free text:
 * there is nothing to judge.
 */
export function scoreFields(
  contract: AnyContract,
  accepted: Readonly<Record<string, AcceptedValue>>,
  replay: Replay,
  free: FreeRules,
): FieldScore[] {
  const missed = new Set(
    differences(contract, accepted, replay, free).map((path) => path.split(".")[0]),
  );
  const values = replay.draft?.values ?? {};
  return Object.keys(contract.fields).map((field): FieldScore => {
    const want = accepted[field];
    if (want === undefined) {
      return { field, outcome: values[field] === undefined ? "matched" : "new" };
    }
    return missed.has(field)
      ? { field, outcome: "differed", accepted: want }
      : { field, outcome: "matched" };
  });
}
