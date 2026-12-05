import type { AnyContract, Validate, Validation } from "stillpoint";
import { type ChangeLimits, changesOf, DEFAULT_LIMITS, poolOf } from "./changes.ts";
import type { GoldenResult } from "./golden.ts";

/** The change that first made a check fire: which golden offer, and the field's new value. */
export interface Witness {
  readonly golden: string;
  readonly value: unknown;
}

export interface BreakOneFieldResult {
  readonly example: string;
  /** Per contract check, each field some change to which made it fire, with the first such change. */
  readonly fires: ReadonlyMap<string, ReadonlyMap<string, Witness>>;
  /** Per contract check, the golden offers it ran on without firing: where a proof can start. */
  readonly openings: ReadonlyMap<string, readonly string[]>;
  /** Validations run, one per change. */
  readonly changes: number;
  /** Empty when every covers claim holds; otherwise one readable entry per failure. */
  readonly problems: readonly string[];
}

/**
 * Proves each contract check's `covers` from the golden offers. On every golden offer whose
 * contract checks run, each field in turn gets schema-valid changes, validated with the offer's
 * run and citations. A check that ran without firing on the golden offer and fires on a change
 * is attributed to the changed field. A covered field is proven once some change to it does
 * that; an uncovered field must never do it. Built-in checks aren't part of the proof: what they
 * cover follows from each field's kind.
 */
export function breakOneField(
  example: { readonly name: string; readonly contract: AnyContract },
  golden: readonly GoldenResult[],
  validate: Validate,
  limits: ChangeLimits = DEFAULT_LIMITS,
): BreakOneFieldResult {
  const { contract } = example;
  const fires = new Map(contract.checks.map((check) => [check.id, new Map<string, Witness>()]));
  const openings = new Map(contract.checks.map((check) => [check.id, [] as string[]]));
  let changes = 0;

  for (const result of golden) {
    const { offer, run, validation } = result;
    if (!runsContractChecks(validation)) continue;
    const quiet = quietChecks(contract, validation);
    for (const id of quiet) openings.get(id)?.push(result.id);
    if (quiet.size === 0) continue;

    const pool = poolOf(
      [offer.values, run.input, ...run.sources.map((source) => source.content)],
      limits,
    );
    for (const [field, { schema }] of Object.entries(contract.fields)) {
      for (const value of changesOf(schema, offer.values[field], pool, limits)) {
        changes += 1;
        const changed = validate(
          contract,
          { values: { ...offer.values, [field]: value }, citations: offer.citations },
          run,
        );
        for (const id of contractChecksFired(contract, changed)) {
          const byField = quiet.has(id) ? fires.get(id) : undefined;
          if (byField !== undefined && !byField.has(field))
            byField.set(field, { golden: result.id, value });
        }
      }
    }
  }

  return {
    example: example.name,
    fires,
    openings,
    changes,
    problems: problemsOf(example, fires, openings),
  };
}

/** Contract checks run only on a complete offer that parses. */
function runsContractChecks(validation: Validation): boolean {
  return (
    validation.missing.length === 0 && !validation.findings.some((f) => f.checkId === "schema")
  );
}

function contractChecksFired(contract: AnyContract, validation: Validation): Set<string> {
  const ids = new Set(contract.checks.map((check) => check.id));
  return new Set(validation.findings.map((f) => f.checkId).filter((id) => ids.has(id)));
}

/**
 * The checks that ran and didn't fire. A gate that fires stops the checks after it, and those
 * aren't quiet: a change that clears the gate lets them run on values the gate kept from them,
 * which is the gate's coverage, not theirs.
 */
function quietChecks(contract: AnyContract, validation: Validation): Set<string> {
  const fired = contractChecksFired(contract, validation);
  const quiet = new Set<string>();
  for (const check of contract.checks) {
    if (!fired.has(check.id)) quiet.add(check.id);
    else if (check.severity === "blocker" && check.gate === true) break;
  }
  return quiet;
}

function problemsOf(
  { name, contract }: { readonly name: string; readonly contract: AnyContract },
  fires: ReadonlyMap<string, ReadonlyMap<string, Witness>>,
  openings: ReadonlyMap<string, readonly string[]>,
): string[] {
  const problems: string[] = [];
  for (const check of contract.checks) {
    const fired = fires.get(check.id) ?? new Map<string, Witness>();
    const opened = openings.get(check.id) ?? [];
    const covers: readonly string[] = check.covers;
    if (opened.length === 0) {
      problems.push(
        `${name}: ${check.id} runs without firing on no golden offer, so nothing can prove it covers ${covers.join(", ")}`,
      );
    } else {
      for (const field of covers.filter((f) => !fired.has(f))) {
        problems.push(
          `${name}: ${check.id} covers ${field}, but no change to ${field} made it fire (golden offers tried: ${opened.join(", ")})`,
        );
      }
    }
    for (const field of Object.keys(contract.fields)) {
      const witness = fired.get(field);
      if (witness === undefined || covers.includes(field)) continue;
      problems.push(
        `${name}: ${check.id} fired on a change to ${field}, which it doesn't cover (golden offer ${witness.golden}, ${field} = ${preview(witness.value)})`,
      );
    }
  }
  return problems;
}

/** A value short enough to read in a test failure. */
export function preview(value: unknown, length = 120): string {
  if (value === undefined) return "absent";
  const text = JSON.stringify(value);
  return text.length <= length ? text : `${text.slice(0, length)}... (${text.length} characters)`;
}
