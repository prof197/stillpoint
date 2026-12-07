import type { FieldName, Fields, Values } from "./fields.ts";
import type { AnyLookup, LookupArgs, LookupNamed, LookupResult } from "./lookup.ts";
import type { Source } from "./sources.ts";

/** A blocker stops settlement, a flag sends the work to a person, info is only recorded. */
export type Severity = "blocker" | "flag" | "info";

/** Who wrote the check: stillpoint itself, the contract's author, or the contract's judgment. */
export type CheckKind = "builtin" | "contract" | "judgment";

/**
 * One problem a check reports, at one or more dotted paths (`letter`, `balances.alice`), each
 * starting at a field the check covers. Paths are plain strings because checks build them in
 * callbacks, where a template literal widens to string; validation enforces the covers rule.
 */
export interface Finding {
  readonly path: string | readonly string[];
  readonly message: string;
}

/** A finding as validation reports and the ledger keeps it. */
export interface RecordedFinding {
  readonly checkId: string;
  readonly checkKind: CheckKind;
  readonly severity: Severity;
  readonly path: readonly string[];
  readonly message: string;
  // Explicitly undefined as well as absent, so a finding parsed by Zod is a RecordedFinding.
  /** For a judgment finding, the questions it rests on. */
  readonly questions?: readonly string[] | undefined;
  /** Set when the agent may revise against this flag: it goes back to the agent like a blocker. */
  readonly revise?: true | undefined;
}

/** One recorded call to a lookup, with its arguments and result as their schemas parse them. */
export interface Recorded<L extends AnyLookup> {
  readonly source: string;
  readonly args: LookupArgs<L>;
  readonly result: LookupResult<L>;
}

/**
 * Everything a check may read besides the offer. There is no clock and no live data here, so
 * replaying a run's recorded context gives the same findings.
 */
export interface CheckContext<I = unknown, L extends readonly AnyLookup[] = readonly AnyLookup[]> {
  readonly input: I;
  /** The run's start, ISO 8601; use it wherever a check would want "now". */
  readonly startedAt: string;
  readonly sources: readonly Source[];
  /** This run's recorded calls to one lookup, oldest first. */
  recorded<N extends L[number]["name"]>(name: N): readonly Recorded<LookupNamed<L, N>>[];
}

interface CheckBase<F extends Fields, I, L extends readonly AnyLookup[]> {
  readonly id: string;
  readonly description?: string;
  /** Every field whose change can make this check fire; break-one-field evals prove it. */
  readonly covers: readonly FieldName<F>[];
  // Method syntax keeps checks of specific contracts assignable to the general Check type.
  run(values: Values<F>, context: CheckContext<I, L>): readonly Finding[];
}

/**
 * Only a blocker can gate: when it fires, the checks after it don't run. Only a flag can let the
 * agent revise against it: off by default, a flag ends the agent's turn in review; with
 * `revise`, it goes back to the agent like a blocker, within the run's try limit, and a run that
 * revised against it always goes to a person. A blocker always goes back, and info never does.
 */
export type Check<
  F extends Fields = Fields,
  I = unknown,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> =
  | (CheckBase<F, I, L> & {
      readonly severity: "blocker";
      readonly gate?: boolean;
      readonly revise?: never;
    })
  | (CheckBase<F, I, L> & {
      readonly severity: "flag";
      readonly gate?: never;
      readonly revise?: boolean;
    })
  | (CheckBase<F, I, L> & {
      readonly severity: "info";
      readonly gate?: never;
      readonly revise?: never;
    });

/**
 * The checks stillpoint runs on every contract, by id. Contract checks can't reuse these ids.
 * - `schema`: the offer's values parse; any issue but an absent field blocks and stops there.
 * - `cites_recorded_source`: every citation names a source recorded in this run.
 * - `extracted_matches_source`: an extracted value isn't empty, cites the field it was copied
 *   from, and equals it or, when the field is text, appears in it as whole words or numbers.
 * - `derived_has_citation`: a derived value cites something, so no unsourced value settles
 *   without a person.
 */
export const BUILTIN_CHECKS = {
  schema: { id: "schema", severity: "blocker" },
  citesRecordedSource: { id: "cites_recorded_source", severity: "blocker" },
  extractedMatchesSource: { id: "extracted_matches_source", severity: "blocker" },
  derivedHasCitation: { id: "derived_has_citation", severity: "flag" },
} as const satisfies Record<string, { id: string; severity: Severity }>;

export const BUILTIN_CHECK_IDS: ReadonlySet<string> = new Set(
  Object.values(BUILTIN_CHECKS).map((check) => check.id),
);

/** Normalizes a finding's path to a list of dotted paths. */
export function findingPaths(path: string | readonly string[]): readonly string[] {
  return typeof path === "string" ? [path] : path;
}
