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

interface CheckBody<F extends Fields, I, L extends readonly AnyLookup[]> {
  readonly description?: string;
  /** Every field whose change can make this check fire; break-one-field evals prove it. */
  readonly covers: readonly FieldName<F>[];
  // Method syntax keeps checks of specific contracts assignable to the general Check type.
  run(values: Values<F>, context: CheckContext<I, L>): readonly Finding[];
}

/**
 * A check as a contract's `checks` object holds it: the key it's declared under is its id, and
 * the order of the keys is the order the checks run in.
 *
 * Only a blocker can gate: when it fires, the checks after it don't run. Only a flag can let the
 * agent revise against it: off by default, a flag ends the agent's turn in review; with
 * `revise`, it goes back to the agent like a blocker, within the run's try limit, and a run that
 * revised against it always goes to a person. A blocker always goes back, and info never does.
 */
export type KeyedCheck<
  F extends Fields = Fields,
  I = unknown,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> = CheckBody<F, I, L> &
  (
    | { readonly severity: "blocker"; readonly gate?: boolean; readonly revise?: never }
    | { readonly severity: "flag"; readonly gate?: never; readonly revise?: boolean }
    | { readonly severity: "info"; readonly gate?: never; readonly revise?: never }
  );

/** A check as a contract's `checks` list holds it, with its id. */
export type Check<
  F extends Fields = Fields,
  I = unknown,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> = KeyedCheck<F, I, L> & { readonly id: string };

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

/**
 * Each lookup's results this run, by lookup name, oldest first: only the calls that succeeded,
 * since a failed call is never a source. The calls' arguments and source ids are in a full
 * check's `context.recorded(name)`.
 */
export type RecordedResults<L extends readonly AnyLookup[] = readonly AnyLookup[]> = {
  readonly [N in L[number]["name"]]: readonly LookupResult<LookupNamed<L, N>>[];
};

/** What a check made with `flag` or `blocker` reads. */
export interface ShortCheckContext<
  F extends Fields = Fields,
  I = unknown,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> {
  readonly values: Values<F>;
  readonly recorded: RecordedResults<L>;
  readonly input: I;
  /** The run's start, ISO 8601; use it wherever a check would want "now". */
  readonly startedAt: string;
}

/**
 * What a check made with `flag` or `blocker` returns: nothing when it holds, or a message,
 * which becomes one finding at every field the check covers. A finding narrows the path.
 */
export type ShortCheckResult = string | Finding | undefined;

/** A contract's checks as an object, keyed by id. */
// biome-ignore lint/suspicious/noExplicitAny: any keyed checks, whatever their contract
export type KeyedChecks = Readonly<Record<string, KeyedCheck<any, any, any>>>;

interface ShortOptions {
  /** What the check holds to, for people reading the contract. */
  readonly description?: string;
}

/**
 * What a contract's `checks` function gets, typed by the contract's fields, input and lookups:
 * `flag` and `blocker`, each taking the fields a check covers and a function that returns a
 * message when the check fires and nothing when it holds. They come from the contract rather
 * than an import because TypeScript can type a check's callback only once the contract's
 * fields are known, and a call written inside the definition is typed before they are.
 */
export interface CheckHelpers<
  F extends Fields = Fields,
  I = unknown,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> {
  /**
   * When `check` returns a message, the run goes to a person. With `revise`, the finding goes
   * back to the agent first, within the run's try limit, and a run that revised against it
   * still goes to a person.
   */
  flag(
    covers: readonly FieldName<F>[],
    check: (context: ShortCheckContext<F, I, L>) => ShortCheckResult,
    options?: ShortOptions & { readonly revise?: boolean },
  ): KeyedCheck<F, I, L>;
  /**
   * When `check` returns a message, the offer can't settle and goes back to the agent. With
   * `gate`, the checks after it don't run when it fires.
   */
  blocker(
    covers: readonly FieldName<F>[],
    check: (context: ShortCheckContext<F, I, L>) => ShortCheckResult,
    options?: ShortOptions & { readonly gate?: boolean },
  ): KeyedCheck<F, I, L>;
}

/** The helpers a `checks` function gets, untyped here: the contract types them. */
const helpers: CheckHelpers = {
  flag: (covers, check, options = {}) =>
    Object.freeze({ severity: "flag" as const, covers, run: runShort(covers, check), ...options }),
  blocker: (covers, check, options = {}) =>
    Object.freeze({
      severity: "blocker" as const,
      covers,
      run: runShort(covers, check),
      ...options,
    }),
};
export const CHECK_HELPERS: CheckHelpers = Object.freeze(helpers);

function runShort<F extends Fields, I, L extends readonly AnyLookup[]>(
  covers: readonly string[],
  check: (context: ShortCheckContext<F, I, L>) => ShortCheckResult,
): (values: Values<F>, context: CheckContext<I, L>) => readonly Finding[] {
  return (values, context) => {
    const results = new Map<string, readonly unknown[]>();
    // A proxy, since a check's context doesn't list the contract's lookups: an unknown name
    // throws as the full context's `recorded` does.
    const recorded = new Proxy({} as RecordedResults<L>, {
      get(_, name) {
        if (typeof name !== "string") return undefined;
        let found = results.get(name);
        if (found === undefined) {
          found = Object.freeze(
            context.recorded(name as L[number]["name"]).map((call) => call.result),
          );
          results.set(name, found);
        }
        return found;
      },
    });
    const result = check({ values, recorded, input: context.input, startedAt: context.startedAt });
    if (result === undefined || result === null) return [];
    if (typeof result === "string") return [{ path: covers, message: result }];
    return [result];
  };
}
