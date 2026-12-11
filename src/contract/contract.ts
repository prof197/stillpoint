import type { z } from "zod";
import {
  BUILTIN_CHECK_IDS,
  CHECK_HELPERS,
  type Check,
  type CheckContext,
  type CheckHelpers,
  type KeyedCheck,
  type Recorded,
} from "./checks.ts";
import type { Dependencies } from "./dependencies.ts";
import {
  derived,
  extracted,
  type Fields,
  type FieldsFrom,
  type FreePath,
  type ObjectFields,
  type ShapeKey,
} from "./fields.ts";
import { answerKindOf, JUDGMENT_CHECK_ID, type Judgment, type Questions } from "./judgment.ts";
import {
  type AnyKeyedLookup,
  type AnyLookup,
  ID_PATTERN,
  isSchema,
  type KeyedLookups,
  type LookupsFrom,
  lookup,
  NAME_PATTERN,
} from "./lookup.ts";
import type { RunContext } from "./sources.ts";

const FIELD_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ContractDefinition<
  N extends string,
  I extends z.ZodType,
  F extends Fields,
  L extends readonly AnyLookup[],
  Q extends Questions<F> = Questions<F>,
> {
  /** Lower snake case; tool names carry it, so one server can host several contracts. */
  readonly name: N;
  /**
   * Bumped by hand whenever the rules change: the fields, lookups, checks or the code they call.
   * The check command fingerprints the code and fails when it changed under the same version.
   */
  readonly version: number;
  /**
   * The defining module's URL: pass `import.meta.url`. The check command reads the module and
   * its relative imports from here to fingerprint the contract; nothing reads it while runs are
   * filled, so a deployment needn't ship its source.
   */
  readonly source: string;
  readonly description: string;
  /** The run's input, validated when a run starts. */
  readonly input: I;
  /**
   * Other contracts' work this one builds on, by the input key each fills: the input must be an
   * object with that key, and its schema there takes the upstream fields' values (a list of
   * them when the dependency takes `many` runs). A downstream run names its upstream runs, and
   * stillpoint fills those keys from them and records each as a source the run can cite.
   */
  readonly dependsOn?: Dependencies<z.output<I>>;
  readonly lookups?: L;
  readonly fields: F;
  /** Contract checks, run in this order on complete offers only. */
  readonly checks: readonly Check<F, z.output<I>, L>[];
  /**
   * At most one judgment, run last, only at a submit where nothing blocked, and never on a
   * person's correction. Its questions and its model are rules like the checks: changing either
   * bumps the version. F isn't inferred from it, so a contract spread into another with new
   * fields still types its fields from the new list.
   */
  readonly judgment?: Judgment<NoInfer<F>, Q>;
  /**
   * The fields with no one right value, or parts of a list's items as `items.task`: free text,
   * such as a letter, or a value with many right answers, such as a set of transfers that
   * settles everyone. Replay and qualification count one as reproduced when it's given and no
   * blocker or flag stands at it; every other field must equal its accepted value. An extracted
   * value is copied from a source, so it has one right value and can't be free.
   */
  readonly free?: readonly FreePath<NoInfer<F>>[];
}

export interface Contract<
  N extends string = string,
  I extends z.ZodType = z.ZodType,
  F extends Fields = Fields,
  L extends readonly AnyLookup[] = readonly AnyLookup[],
  Q extends Questions<F> = Questions<F>,
> extends ContractDefinition<N, I, F, L, Q> {
  readonly lookups: L;
}

// biome-ignore lint/suspicious/noExplicitAny: any contract, whatever its types
export type AnyContract = Contract<string, any, Fields, readonly AnyLookup[]>;

/**
 * What defineContract takes: a contract definition, where three parts may also be written
 * short. Fields may be a `z.object`, each key a derived field unless `extracted` names it.
 * Lookups may be an object, each key naming the lookup it holds. Checks may be an object of
 * checks without ids, or a function given `flag` and `blocker` that returns one: each key is
 * its check's id, and the keys' order is the order the checks run in.
 */
export type ContractInput<
  N extends string,
  I extends z.ZodType,
  D extends Fields | ObjectFields,
  X extends readonly ShapeKey<D>[],
  LD extends readonly AnyLookup[] | KeyedLookups,
  Q extends Questions<FieldsFrom<D, X[number]>>,
> = Omit<
  ContractDefinition<N, I, FieldsFrom<D, X[number]>, LookupsFrom<LD>, Q>,
  "fields" | "lookups" | "checks"
> & {
  readonly fields: D;
  /** With fields as a `z.object`: the keys whose values are copied from a source. */
  readonly extracted?: X;
  readonly lookups?: LD;
  readonly checks:
    | readonly Check<FieldsFrom<D, X[number]>, z.output<I>, LookupsFrom<LD>>[]
    | Readonly<Record<string, KeyedCheck<FieldsFrom<D, X[number]>, z.output<I>, LookupsFrom<LD>>>>
    | ((
        helpers: CheckHelpers<FieldsFrom<D, X[number]>, z.output<I>, LookupsFrom<LD>>,
      ) => Readonly<
        Record<string, KeyedCheck<FieldsFrom<D, X[number]>, z.output<I>, LookupsFrom<LD>>>
      >);
};

export function defineContract<
  const N extends string,
  I extends z.ZodType,
  D extends Fields | ObjectFields,
  const X extends readonly ShapeKey<D>[] = readonly [],
  const LD extends readonly AnyLookup[] | KeyedLookups = readonly [],
  // No questions unless a judgment names some, so a contract without one can be spread into
  // another with different fields.
  const Q extends Questions<FieldsFrom<D, X[number]>> = Readonly<Record<never, never>>,
>(
  definition: ContractInput<N, I, D, X, LD, Q>,
): Contract<N, I, FieldsFrom<D, X[number]>, LookupsFrom<LD>, Q> {
  const full = written(
    definition as unknown as ContractInput<string, z.ZodType, Fields, [], [], Questions>,
  );
  assertWellFormed(full, full.lookups);
  const contract = {
    ...full,
    ...(full.free === undefined ? {} : { free: Object.freeze([...full.free]) }),
  };
  Object.defineProperty(contract, BRAND, { value: true });
  return Object.freeze(contract) as unknown as Contract<
    N,
    I,
    FieldsFrom<D, X[number]>,
    LookupsFrom<LD>,
    Q
  >;
}

/** The definition with its short parts written out, as everything that reads a contract sees it. */
function written(
  input: ContractInput<string, z.ZodType, Fields, [], [], Questions>,
): Contract<string, z.ZodType, Fields, readonly AnyLookup[]> {
  const fail = (problem: string): never => {
    throw new Error(`Contract "${String(input.name)}": ${problem}`);
  };
  const { extracted: copied, ...definition } = input as typeof input & {
    readonly extracted?: unknown;
  };
  const declared: unknown = definition.fields;
  let fields: Fields;
  if (isSchema(declared)) {
    const shape = (declared as { shape?: unknown }).shape;
    if (typeof shape !== "object" || shape === null) {
      fail("its fields must be a z.object or an object of fields.");
    }
    const keys = Object.keys(shape as object);
    const named = copied ?? [];
    if (!Array.isArray(named)) fail("its extracted fields must be a list of the object's keys.");
    const seen = new Set<string>();
    for (const key of named as unknown[]) {
      if (typeof key !== "string" || !keys.includes(key)) {
        fail(`extracted field "${String(key)}" isn't a key of its fields.`);
      }
      if (seen.has(key as string)) fail(`extracted field "${String(key)}" is named twice.`);
      seen.add(key as string);
    }
    fields = Object.fromEntries(
      Object.entries(shape as Record<string, z.ZodType>).map(([key, schema]) => [
        key,
        seen.has(key) ? extracted(schema) : derived(schema),
      ]),
    );
  } else {
    if (copied !== undefined) {
      fail("only fields given as a z.object take extracted; use extracted() on each field.");
    }
    fields = declared as Fields;
  }

  const given: unknown = definition.lookups ?? [];
  let lookups: readonly AnyLookup[];
  if (Array.isArray(given)) {
    lookups = given as readonly AnyLookup[];
  } else {
    if (typeof given !== "object" || given === null)
      fail("its lookups must be a list or an object.");
    lookups = Object.entries(given as Record<string, AnyKeyedLookup & { name?: unknown }>).map(
      ([name, keyed]) => {
        if (keyed.name !== undefined && keyed.name !== name) {
          fail(`lookup "${name}" is named "${String(keyed.name)}"; its key names it.`);
        }
        return lookup({
          name,
          description: keyed.description ?? name,
          input: keyed.input,
          output: keyed.output,
          run: keyed.run,
        });
      },
    );
  }

  const declaredChecks: unknown = definition.checks;
  const checks: unknown =
    typeof declaredChecks === "function" ? declaredChecks(CHECK_HELPERS) : declaredChecks;
  const listed = Array.isArray(checks)
    ? (checks as readonly Check[])
    : typeof checks === "object" && checks !== null
      ? Object.entries(checks as Record<string, KeyedCheck & { id?: unknown }>).map(
          ([id, check]) => {
            if (check.id !== undefined && check.id !== id) {
              fail(`check "${id}" has the id "${String(check.id)}"; its key is its id.`);
            }
            return { ...check, id } as Check;
          },
        )
      : fail("its checks must be a list or an object.");

  return { ...definition, fields, lookups, checks: listed } as Contract<
    string,
    z.ZodType,
    Fields,
    readonly AnyLookup[]
  >;
}

// A registered symbol, so a contract is recognized even by another copy of stillpoint, as when
// the check command imports a project's contracts.
const BRAND = Symbol.for("stillpoint.contract");

/** Whether a value was made by defineContract, and so passed its checks. */
export function isContract(value: unknown): value is AnyContract {
  return typeof value === "object" && value !== null && Object.hasOwn(value, BRAND);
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
  if (typeof definition.source !== "string" || !URL.canParse(definition.source)) {
    fail("its source must be the defining module's URL: pass import.meta.url.");
  }

  for (const [name, field] of Object.entries(definition.fields)) {
    if (!FIELD_NAME_PATTERN.test(name)) fail(`field "${name}" must be an identifier.`);
    if (field.kind === "list") {
      for (const part of Object.keys(field.parts)) {
        if (!FIELD_NAME_PATTERN.test(part)) fail(`part "${name}.${part}" must be an identifier.`);
      }
    }
  }

  assertDependencies(definition, fail);
  assertFree(definition, fail);

  const lookupNames = new Set<string>();
  for (const { name } of lookups) {
    if (!ID_PATTERN.test(name)) fail(`lookup name "${name}" must be lower camel or snake case.`);
    if (lookupNames.has(name)) fail(`lookup "${name}" is declared twice.`);
    lookupNames.add(name);
  }

  const checkIds = new Set<string>();
  for (const check of definition.checks) {
    const { id, severity } = check as { id: string; severity: string };
    if (!ID_PATTERN.test(id)) fail(`check id "${id}" must be lower camel or snake case.`);
    if (BUILTIN_CHECK_IDS.has(id)) fail(`check id "${id}" is reserved for a built-in check.`);
    if (checkIds.has(id)) fail(`check id "${id}" is used twice.`);
    checkIds.add(id);
    if (!["blocker", "flag", "info"].includes(severity)) {
      fail(`check "${id}" has an unknown severity.`);
    }
    if (check.gate !== undefined && severity !== "blocker") {
      fail(`check "${id}" is a ${severity}, and only a blocker can gate.`);
    }
    if (id === JUDGMENT_CHECK_ID) fail(`check id "${id}" is reserved for the judgment.`);
    if (check.revise !== undefined && severity !== "flag") {
      fail(`check "${id}" is a ${severity}, and only a flag can let the agent revise against it.`);
    }
    if (check.revise !== undefined && typeof check.revise !== "boolean") {
      fail(`check "${id}" must set revise to true or false.`);
    }
    if (check.covers.length === 0) fail(`check "${id}" covers no field.`);
    for (const field of check.covers) {
      if (!Object.hasOwn(definition.fields, field)) {
        fail(`check "${id}" covers "${field}", which is not a field.`);
      }
    }
  }

  const judgment = definition.judgment;
  if (judgment === undefined) return;
  const { provider, id: model } = judgment.model ?? {};
  if (
    typeof provider !== "string" ||
    provider === "" ||
    typeof model !== "string" ||
    model === ""
  ) {
    fail("its judgment must pin a model: a provider and a model id.");
  }
  const questions = Object.entries(judgment.questions ?? {});
  if (questions.length === 0) fail("its judgment asks no question.");
  for (const [id, question] of questions) {
    if (!FIELD_NAME_PATTERN.test(id)) fail(`judgment question "${id}" must be an identifier.`);
    if (typeof question.ask !== "string" || question.ask.trim() === "") {
      fail(`judgment question "${id}" must ask something.`);
    }
    if (
      question.criteria !== undefined &&
      (typeof question.criteria !== "string" || question.criteria.trim() === "")
    ) {
      fail(`judgment question "${id}" has empty criteria.`);
    }
    if (answerKindOf(question.answer) === undefined) {
      fail(
        `judgment question "${id}" must be answered yes or no, from a list of choices, or on a scale().`,
      );
    }
    if (question.revise !== undefined && typeof question.revise !== "boolean") {
      fail(`judgment question "${id}" must set revise to true or false.`);
    }
    if (question.covers.length === 0) fail(`judgment question "${id}" covers no field.`);
    for (const field of question.covers) {
      if (!Object.hasOwn(definition.fields, field)) {
        fail(`judgment question "${id}" covers "${field}", which is not a field.`);
      }
    }
  }
  if (typeof judgment.judge !== "function") fail("its judgment needs a judge.");
}

function assertFree(
  definition: ContractDefinition<string, z.ZodType, Fields, readonly AnyLookup[]>,
  fail: (problem: string) => never,
): void {
  const free: unknown = definition.free;
  if (free === undefined) return;
  if (!Array.isArray(free)) fail("its free fields must be a list.");
  const seen = new Set<string>();
  for (const path of free as unknown[]) {
    if (typeof path !== "string") fail(`free field "${String(path)}" must be a field's name.`);
    const named = path as string;
    if (seen.has(named)) fail(`free field "${named}" is named twice.`);
    seen.add(named);
    const [field = "", part, ...rest] = named.split(".");
    const declared = Object.hasOwn(definition.fields, field) ? definition.fields[field] : undefined;
    const leaf =
      part === undefined
        ? declared
        : declared?.kind === "list" && Object.hasOwn(declared.parts, part)
          ? declared.parts[part]
          : undefined;
    if (leaf === undefined || rest.length > 0) {
      fail(`free field "${named}" is neither a field nor a part of a list's items.`);
    }
    const copied =
      leaf?.kind === "list"
        ? Object.values(leaf.parts).some((p) => p.kind === "extracted")
        : leaf?.kind === "extracted";
    if (copied)
      fail(`free field "${named}" holds values copied from a source, so it can't be free.`);
  }
}

function assertDependencies(
  definition: ContractDefinition<string, z.ZodType, Fields, readonly AnyLookup[]>,
  fail: (problem: string) => never,
): void {
  const dependsOn: unknown = definition.dependsOn;
  if (dependsOn === undefined) return;
  if (typeof dependsOn !== "object" || dependsOn === null) {
    fail("its dependencies must be an object, by input key.");
  }
  const entries = Object.entries(dependsOn as Record<string, unknown>);
  if (entries.length === 0) return;
  // A Zod object exposes its keys as `shape`; any other input has no key to fill.
  const shape = (definition.input as { shape?: unknown }).shape;
  if (typeof shape !== "object" || shape === null) {
    fail("its input must be an object, so its dependencies have keys to fill.");
  }
  for (const [key, value] of entries) {
    if (!Object.hasOwn(shape as object, key)) {
      fail(`dependency "${key}" fills no key of its input.`);
    }
    const dependency = value as Record<string, unknown> | undefined;
    if (dependency === undefined) continue;
    if (typeof dependency.contract !== "string" || !NAME_PATTERN.test(dependency.contract)) {
      fail(`dependency "${key}" must name a contract, in lower snake case.`);
    }
    const fields = dependency.fields;
    if (!Array.isArray(fields) || fields.length === 0) {
      fail(`dependency "${key}" reads no field.`);
    }
    const seen = new Set<string>();
    for (const field of fields as unknown[]) {
      if (typeof field !== "string" || !FIELD_NAME_PATTERN.test(field)) {
        fail(`dependency "${key}" reads "${String(field)}", which isn't a field name.`);
      }
      if (seen.has(field)) fail(`dependency "${key}" reads "${field}" twice.`);
      seen.add(field);
    }
    for (const flag of ["many", "requirePriorSettlement"] as const) {
      if (dependency[flag] !== undefined && typeof dependency[flag] !== "boolean") {
        fail(`dependency "${key}" must set ${flag} to true or false.`);
      }
    }
  }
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
