import { createHash } from "node:crypto";
import { z } from "zod";
import { BUILTIN_CHECK_IDS, type Check, type CheckContext, type Recorded } from "./checks.ts";
import type { Field, Fields } from "./fields.ts";
import { type AnyLookup, NAME_PATTERN } from "./lookup.ts";
import type { RunContext } from "./sources.ts";

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ContractDefinition<
  N extends string,
  I extends z.ZodType,
  F extends Fields,
  L extends readonly AnyLookup[],
> {
  /** Lower snake case; tool names carry it, so one server can host several contracts. */
  readonly name: N;
  /** Bumped by hand whenever fields, lookups or checks change. */
  readonly version: number;
  readonly description: string;
  /** The run's input, validated when a run starts. */
  readonly input: I;
  readonly lookups?: L;
  readonly fields: F;
  /** Contract checks, run in this order on complete offers only. */
  readonly checks: readonly Check<F, z.output<I>, L>[];
}

export interface Contract<
  N extends string = string,
  I extends z.ZodType = z.ZodType,
  F extends Fields = Fields,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
> extends ContractDefinition<N, I, F, L> {
  readonly lookups: L;
  /**
   * A hash of the fields, lookups and checks, each check's code included, so a change made
   * without a version bump shows up as two fingerprints under one version.
   */
  readonly fingerprint: string;
}

// biome-ignore lint/suspicious/noExplicitAny: any contract, whatever its types
export type AnyContract = Contract<string, any, Fields, readonly AnyLookup[]>;

export function defineContract<
  const N extends string,
  I extends z.ZodType,
  F extends Fields,
  const L extends readonly AnyLookup[] = readonly [],
>(definition: ContractDefinition<N, I, F, L>): Contract<N, I, F, L> {
  const lookups = (definition.lookups ?? []) as L;
  assertWellFormed(definition, lookups);
  return Object.freeze({
    ...definition,
    lookups,
    fingerprint: fingerprint({ ...definition, lookups }),
  });
}

// Types already enforce most of this; these checks catch JavaScript callers and casts.
function assertWellFormed(
  definition: ContractDefinition<string, z.ZodType, Fields, readonly AnyLookup[]>,
  lookups: readonly AnyLookup[],
): void {
  const fail = (problem: string): never => {
    throw new Error(`Contract "${definition.name}": ${problem}`);
  };
  if (!NAME_PATTERN.test(definition.name)) fail("its name must be lower snake case.");
  if (!Number.isInteger(definition.version) || definition.version < 1) {
    fail("its version must be a positive integer.");
  }

  for (const [name, field] of Object.entries(definition.fields)) {
    if (!FIELD_NAME_PATTERN.test(name)) fail(`field "${name}" must be an identifier.`);
    if (field.kind === "list") {
      for (const part of Object.keys(field.parts)) {
        if (!FIELD_NAME_PATTERN.test(part)) fail(`part "${name}.${part}" must be an identifier.`);
      }
    }
  }

  const lookupNames = new Set<string>();
  for (const { name } of lookups) {
    if (lookupNames.has(name)) fail(`lookup "${name}" is declared twice.`);
    lookupNames.add(name);
  }

  const checkIds = new Set<string>();
  for (const check of definition.checks) {
    const { id, severity } = check as { id: string; severity: string };
    if (!NAME_PATTERN.test(id)) fail(`check id "${id}" must be lower snake case.`);
    if (BUILTIN_CHECK_IDS.has(id)) fail(`check id "${id}" is reserved for a built-in check.`);
    if (checkIds.has(id)) fail(`check id "${id}" is used twice.`);
    checkIds.add(id);
    if (!["blocker", "flag", "info"].includes(severity)) {
      fail(`check "${id}" has an unknown severity.`);
    }
    if (check.gate !== undefined && severity !== "blocker") {
      fail(`check "${id}" is a ${severity}, and only a blocker can gate.`);
    }
    if (check.covers.length === 0) fail(`check "${id}" covers no field.`);
    for (const field of check.covers) {
      if (!Object.hasOwn(definition.fields, field)) {
        fail(`check "${id}" covers "${field}", which is not a field.`);
      }
    }
  }
}

/**
 * Hashes what the contract checks, not how it's presented: the version and description are left
 * out. Check code is read with Function.prototype.toString, so helpers a check calls are not
 * included, and the same source compiled two ways (a test transform, a build) hashes
 * differently; runs from one deployment compare cleanly.
 */
function fingerprint(
  contract: ContractDefinition<string, z.ZodType, Fields, readonly AnyLookup[]> & {
    readonly lookups: readonly AnyLookup[];
  },
): string {
  const schema = (type: z.ZodType) => z.toJSONSchema(type, { unrepresentable: "any" });
  const code = (fn: (...args: never[]) => unknown) => fn.toString().replace(/\s+/g, " ");
  const field = (f: Field) =>
    f.kind === "list"
      ? {
          kind: f.kind,
          parts: Object.fromEntries(Object.entries(f.parts).map(([n, p]) => [n, p.kind])),
          schema: schema(f.schema),
        }
      : { kind: f.kind, schema: schema(f.schema) };
  const content = {
    name: contract.name,
    input: schema(contract.input),
    fields: Object.fromEntries(Object.entries(contract.fields).map(([n, f]) => [n, field(f)])),
    lookups: contract.lookups.map((l) => ({
      name: l.name,
      description: l.description,
      input: schema(l.input),
      output: schema(l.output),
    })),
    checks: contract.checks.map((c) => ({
      id: c.id,
      severity: c.severity,
      gate: c.gate ?? false,
      covers: c.covers,
      run: code(c.run),
    })),
  };
  return createHash("sha256").update(canonicalJson(content)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * The context a contract's checks see for one run. Recorded calls are parsed by their lookup's
 * schemas as they're read, so a check gets typed values or a clear error.
 */
export function createCheckContext<C extends AnyContract>(
  contract: C,
  run: RunContext<z.output<C["input"]>>,
): CheckContext<z.output<C["input"]>, C["lookups"]> {
  return {
    input: run.input,
    startedAt: run.startedAt,
    sources: run.sources,
    recorded(name) {
      const declared = contract.lookups.find((l) => l.name === name);
      if (declared === undefined) {
        throw new Error(`Contract "${contract.name}" has no lookup named "${name}".`);
      }
      return run.sources.flatMap((source) =>
        source.kind === "lookup" && source.lookup === name
          ? [
              {
                source: source.id,
                args: declared.input.parse(source.args),
                result: declared.output.parse(source.content),
              } as Recorded<never>,
            ]
          : [],
      );
    },
  };
}
