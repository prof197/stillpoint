import fc from "fast-check";
import type { z } from "zod";

/**
 * Schema-valid changes to one field's value, for break-one-field. Two sources feed it: edits near
 * the current value, which reach the conditions checks test (a total off by one, a date a day
 * early, an item dropped from a list), and fast-check samples from the schema, which reach what
 * the edits don't think of. Samples draw on fast-check's global seed, so with the seed fixed in
 * the Vitest setup the changes, and every result built on them, are the same on every run.
 */

/** Strings and numbers seen in the offer, its input and its sources, to swap into a value. */
export interface Pool {
  readonly strings: readonly string[];
  readonly numbers: readonly number[];
}

export interface ChangeLimits {
  /** The most changes returned for one value. */
  readonly max: number;
  /** Samples of a whole new value from the schema. */
  readonly wholeSamples: number;
  /** Samples that replace one leaf inside the value. */
  readonly leafSamples: number;
  /** Items of a list, or keys of a record, whose insides get deterministic edits. */
  readonly itemsVisited: number;
  /** Strings and numbers kept in a pool, each. */
  readonly poolSize: number;
}

// About 300 validations per golden offer and field keeps four examples of ten offers each, with
// a handful of fields, to a few seconds; the deterministic edits come first in that budget.
export const DEFAULT_LIMITS: ChangeLimits = {
  max: 300,
  wholeSamples: 16,
  leafSamples: 32,
  itemsVisited: 4,
  poolSize: 24,
};

/** Longer than a few thousand characters, past any length a check is likely to allow. */
export const LONG_TEXT = 5_000;
const DATE_SHIFTS = [-365, -30, -1, 1, 30, 365];

export function poolOf(values: readonly unknown[], limits = DEFAULT_LIMITS): Pool {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const visit = (value: unknown): void => {
    if (typeof value === "string") strings.add(value);
    else if (typeof value === "number" && Number.isFinite(value)) numbers.add(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (isPlainObject(value)) {
      for (const [key, inner] of Object.entries(value)) {
        strings.add(key);
        visit(inner);
      }
    }
  };
  values.forEach(visit);
  return {
    strings: [...strings].slice(0, limits.poolSize),
    numbers: [...numbers].slice(0, limits.poolSize),
  };
}

/**
 * Up to `limits.max` distinct values, each different from `value` and accepted by `schema`, in a
 * fixed order: deterministic edits, thinned evenly if there are too many, then samples.
 */
export function changesOf(
  schema: z.ZodType,
  value: unknown,
  pool: Pool,
  limits = DEFAULT_LIMITS,
): unknown[] {
  const seen = new Set([keyOf(value)]);
  const fresh = (candidates: readonly unknown[]) =>
    candidates.filter((candidate) => {
      const key = keyOf(candidate);
      if (seen.has(key)) return false;
      seen.add(key);
      return schema.safeParse(candidate).success;
    });
  const edits = fresh(editsOf(schema, value, pool, limits));
  const samples = fresh(samplesOf(schema, value, pool, limits));
  return [...thin(edits, limits.max - samples.length), ...samples].slice(0, limits.max);
}

// ---- Zod introspection -------------------------------------------------------------------

interface CheckDef {
  readonly check: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly length?: number;
  readonly value?: number | bigint;
  readonly inclusive?: boolean;
  readonly format?: string;
}

/** The parts of Zod 4's internal definitions read here; everything else is left alone. */
interface Def {
  readonly type: string;
  readonly checks?: readonly { readonly _zod: { readonly def: CheckDef } }[];
  readonly format?: string;
  readonly innerType?: z.ZodType;
  readonly in?: z.ZodType;
  readonly element?: z.ZodType;
  readonly shape?: Readonly<Record<string, z.ZodType>>;
  readonly keyType?: z.ZodType;
  readonly valueType?: z.ZodType;
  readonly entries?: Readonly<Record<string, string | number>>;
  readonly values?: readonly unknown[];
  readonly options?: readonly z.ZodType[];
}

function defOf(schema: z.ZodType): Def {
  return (schema as unknown as { _zod: { def: Def } })._zod.def;
}

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch"]);

/** Strips wrappers that don't change which values a leaf can take, keeping optional and nullable. */
function innerOf(def: Def): z.ZodType | undefined {
  if (def.type === "pipe") return def.in;
  if (WRAPPERS.has(def.type) || def.type === "nonoptional") return def.innerType;
  return undefined;
}

function checksOf(def: Def): CheckDef[] {
  return (def.checks ?? []).map((check) => check._zod.def);
}

interface Range {
  readonly min?: number | undefined;
  readonly max?: number | undefined;
}

function lengthRange(def: Def): Range {
  let range: { min?: number | undefined; max?: number | undefined } = {};
  for (const check of checksOf(def)) {
    if (check.check === "min_length") range.min = check.minimum;
    if (check.check === "max_length") range.max = check.maximum;
    if (check.check === "length_equals") range = { min: check.length, max: check.length };
  }
  return range;
}

interface NumberRange {
  readonly int: boolean;
  readonly min: number;
  readonly max: number;
  readonly minExcluded: boolean;
  readonly maxExcluded: boolean;
}

function numberRange(def: Def): NumberRange {
  const isInt = (format: string | undefined) => format !== undefined && /int/.test(format);
  const range = {
    int: isInt(def.format),
    min: def.format === "uint32" ? 0 : Number.NEGATIVE_INFINITY,
    max: Number.POSITIVE_INFINITY,
    minExcluded: false,
    maxExcluded: false,
  };
  for (const check of checksOf(def)) {
    if (check.check === "number_format" && isInt(check.format)) range.int = true;
    if (check.check === "greater_than" && check.value !== undefined) {
      range.min = Number(check.value);
      range.minExcluded = check.inclusive !== true;
    }
    if (check.check === "less_than" && check.value !== undefined) {
      range.max = Number(check.value);
      range.maxExcluded = check.inclusive !== true;
    }
  }
  return range;
}

function stringFormat(def: Def): string | undefined {
  return def.format ?? checksOf(def).find((check) => check.check === "string_format")?.format;
}

// ---- Deterministic edits -----------------------------------------------------------------

function editsOf(schema: z.ZodType, value: unknown, pool: Pool, limits: ChangeLimits): unknown[] {
  const def = defOf(schema);
  const inner = innerOf(def);
  if (inner !== undefined) {
    const edits = editsOf(inner, value, pool, limits);
    if (def.type === "optional") return [undefined, ...edits];
    if (def.type === "nullable") return [null, ...edits];
    return edits;
  }
  switch (def.type) {
    case "union":
      return (def.options ?? []).flatMap((option) => editsOf(option, value, pool, limits));
    case "number":
      return numberEdits(numberRange(def), value, pool);
    case "string":
      return typeof value === "string" ? stringEdits(value, pool) : [...pool.strings];
    case "boolean":
      return [true, false];
    case "enum":
      return Object.values(def.entries ?? {});
    case "literal":
      return [...(def.values ?? [])];
    case "array":
      return Array.isArray(value) && def.element !== undefined
        ? arrayEdits(def.element, value, pool, limits)
        : [];
    case "object":
      return isPlainObject(value) ? objectEdits(def.shape ?? {}, value, pool, limits) : [];
    case "record":
      return isPlainObject(value) && def.valueType !== undefined
        ? recordEdits(def.valueType, value, pool, limits)
        : [];
    default:
      return [];
  }
}

function numberEdits(range: NumberRange, value: unknown, pool: Pool): number[] {
  const near =
    typeof value === "number"
      ? [value + 1, value - 1, value * 2, value * 100, 0, -value, Math.trunc(value / 2)]
      : [0, 1];
  if (typeof value === "number" && !range.int) near.push(value + 0.5, value / 2);
  // Just inside an exclusive bound: the next integer, or a hundredth for other numbers.
  const step = range.int ? 1 : 0.01;
  const bounds = [
    range.minExcluded ? range.min + step : range.min,
    range.maxExcluded ? range.max - step : range.max,
  ];
  return [...near, ...bounds, ...pool.numbers].filter(Number.isFinite);
}

function stringEdits(value: string, pool: Pool): string[] {
  const middle = Math.floor(value.length / 2);
  const removeAt = (at: number) => value.slice(0, at) + value.slice(at + 1);
  const replaced = (char: string | undefined) =>
    char === undefined
      ? "x"
      : /\d/.test(char)
        ? String((Number(char) + 1) % 10)
        : char === "x"
          ? "y"
          : "x";
  return [
    "",
    value.slice(0, middle),
    `${value} and more`,
    removeAt(0),
    removeAt(middle),
    removeAt(value.length - 1),
    value.slice(0, middle) + replaced(value[middle]) + value.slice(middle + 1),
    longText(value),
    ...bumpedNumbers(value),
    ...shiftedDates(value),
    ...pool.strings,
  ];
}

function longText(value: string): string {
  const unit = value === "" ? "x" : `${value} `;
  return unit.repeat(Math.ceil(LONG_TEXT / unit.length) + 1);
}

/** The first and last numbers inside the text, each raised by one, such as an amount in a letter. */
function bumpedNumbers(value: string): string[] {
  const runs = [...value.matchAll(/\d+/g)];
  return [runs[0], runs.at(-1)].flatMap((run) =>
    run === undefined
      ? []
      : [
          value.slice(0, run.index) +
            String(Number(run[0]) + 1) +
            value.slice(run.index + run[0].length),
        ],
  );
}

/** For a value starting with an ISO date (a date or a date-time), the same value days apart. */
export function shiftedDates(value: string): string[] {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match === null) return [];
  const [, year, month, day] = match.map(Number);
  return DATE_SHIFTS.map((days) => {
    const shifted = new Date(
      Date.UTC(year as number, (month as number) - 1, (day as number) + days),
    );
    return shifted.toISOString().slice(0, 10) + value.slice(10);
  });
}

function arrayEdits(
  element: z.ZodType,
  items: readonly unknown[],
  pool: Pool,
  limits: ChangeLimits,
): unknown[][] {
  const visited = spread(items.length, limits.itemsVisited);
  const edits: unknown[][] = [];
  for (const at of visited) {
    edits.push(items.toSpliced(at, 1));
    edits.push(items.toSpliced(at, 0, items[at]));
  }
  const arbitrary = arbitraryOf(element, pool);
  if (arbitrary !== undefined) {
    for (const added of fc.sample(arbitrary, 2)) edits.push([...items, added]);
  }
  if (items.length > 1) edits.push(items.toReversed());
  edits.push([]);
  for (const at of visited) {
    for (const edit of editsOf(element, items[at], pool, limits)) edits.push(items.with(at, edit));
  }
  return edits;
}

function objectEdits(
  shape: Readonly<Record<string, z.ZodType>>,
  object: Readonly<Record<string, unknown>>,
  pool: Pool,
  limits: ChangeLimits,
): Record<string, unknown>[] {
  const edits: Record<string, unknown>[] = [];
  for (const [key, schema] of Object.entries(shape)) {
    if (Object.hasOwn(object, key) && schema.safeParse(undefined).success) {
      const { [key]: _, ...rest } = object;
      edits.push(rest);
    }
    for (const edit of editsOf(schema, object[key], pool, limits))
      edits.push({ ...object, [key]: edit });
  }
  return edits;
}

function recordEdits(
  valueType: z.ZodType,
  record: Readonly<Record<string, unknown>>,
  pool: Pool,
  limits: ChangeLimits,
): Record<string, unknown>[] {
  const keys = Object.keys(record);
  const visited = spread(keys.length, limits.itemsVisited).map((at) => keys[at] as string);
  const newKey = pool.strings.find((s) => s !== "" && !Object.hasOwn(record, s)) ?? "extra";
  const edits: Record<string, unknown>[] = [];
  for (const key of visited) {
    const { [key]: removed, ...rest } = record;
    edits.push(rest);
    edits.push({ ...rest, [newKey]: removed });
  }
  if (keys.length > 0) edits.push({ ...record, [newKey]: record[keys[0] as string] });
  edits.push({});
  for (const key of visited) {
    for (const edit of editsOf(valueType, record[key], pool, limits))
      edits.push({ ...record, [key]: edit });
  }
  return edits;
}

// ---- fast-check samples ------------------------------------------------------------------

function samplesOf(schema: z.ZodType, value: unknown, pool: Pool, limits: ChangeLimits): unknown[] {
  const samples: unknown[] = [];
  const whole = arbitraryOf(schema, pool);
  if (whole !== undefined) samples.push(...fc.sample(whole, limits.wholeSamples));
  const leaves = leavesOf(schema, value, []).flatMap((leaf) => {
    const arbitrary = arbitraryOf(leaf.schema, pool, leaf.value);
    return arbitrary === undefined ? [] : [{ path: leaf.path, arbitrary }];
  });
  if (leaves.length > 0) {
    const replaced = fc
      .constantFrom(...leaves)
      .chain(({ path, arbitrary }) => arbitrary.map((leaf) => setAt(value, path, leaf)));
    samples.push(...fc.sample(replaced, limits.leafSamples));
  }
  return samples;
}

interface Leaf {
  readonly path: readonly (string | number)[];
  readonly schema: z.ZodType;
  readonly value: unknown;
}

function leavesOf(schema: z.ZodType, value: unknown, path: readonly (string | number)[]): Leaf[] {
  const def = defOf(schema);
  const inner = innerOf(def);
  if (inner !== undefined && !["optional", "nullable"].includes(def.type)) {
    return leavesOf(inner, value, path);
  }
  if (def.type === "array" && Array.isArray(value) && def.element !== undefined) {
    const element = def.element;
    return value.flatMap((item, at) => leavesOf(element, item, [...path, at]));
  }
  if (def.type === "object" && isPlainObject(value)) {
    return Object.entries(def.shape ?? {}).flatMap(([key, prop]) =>
      leavesOf(prop, value[key], [...path, key]),
    );
  }
  if (def.type === "record" && isPlainObject(value) && def.valueType !== undefined) {
    const valueType = def.valueType;
    return Object.keys(value).flatMap((key) => leavesOf(valueType, value[key], [...path, key]));
  }
  return [{ path, schema, value }];
}

/** An arbitrary over values the schema accepts, or mostly so; changesOf filters the rest. */
function arbitraryOf(
  schema: z.ZodType,
  pool: Pool,
  near?: unknown,
): fc.Arbitrary<unknown> | undefined {
  const def = defOf(schema);
  const inner = innerOf(def);
  if (def.type === "optional" || def.type === "nullable") {
    const arbitrary = inner === undefined ? undefined : arbitraryOf(inner, pool, near);
    const nil = def.type === "optional" ? undefined : null;
    return arbitrary === undefined ? fc.constant(nil) : fc.option(arbitrary, { nil, freq: 4 });
  }
  if (inner !== undefined) return arbitraryOf(inner, pool, near);
  const pooled = <T>(values: readonly T[]) =>
    values.length === 0 ? [] : [fc.constantFrom(...values) as fc.Arbitrary<unknown>];
  const either = (arbitraries: fc.Arbitrary<unknown>[]) =>
    arbitraries.length === 0 ? undefined : fc.oneof(...arbitraries);
  switch (def.type) {
    case "union":
      return either((def.options ?? []).flatMap((option) => arbitraryOf(option, pool, near) ?? []));
    case "number":
      return either([numberArbitrary(numberRange(def), near), ...pooled(pool.numbers)]);
    case "string":
      return either([...stringArbitraries(def, near), ...pooled(pool.strings)]);
    case "boolean":
      return fc.boolean();
    case "enum":
      return either(pooled(Object.values(def.entries ?? {})));
    case "literal":
      return either(pooled(def.values ?? []));
    case "array": {
      const element = def.element && arbitraryOf(def.element, pool);
      if (element === undefined) return undefined;
      const { min = 0, max = min + 4 } = lengthRange(def);
      return fc.array(element, {
        minLength: min,
        maxLength: Math.max(min, Math.min(max, min + 4)),
      });
    }
    case "object": {
      const shape = Object.entries(def.shape ?? {});
      const parts = shape.map(([key, prop]) => [key, arbitraryOf(prop, pool)] as const);
      if (parts.some(([, arbitrary]) => arbitrary === undefined)) return undefined;
      const requiredKeys = shape
        .filter(([, prop]) => !prop.safeParse(undefined).success)
        .map(([key]) => key);
      return fc.record(Object.fromEntries(parts) as Record<string, fc.Arbitrary<unknown>>, {
        requiredKeys,
      });
    }
    case "record": {
      const key = def.keyType && arbitraryOf(def.keyType, pool);
      const value = def.valueType && arbitraryOf(def.valueType, pool);
      if (key === undefined || value === undefined) return undefined;
      return fc.dictionary(key.map(String), value, { maxKeys: 4 });
    }
    default:
      return undefined;
  }
}

function numberArbitrary(range: NumberRange, near: unknown): fc.Arbitrary<unknown> {
  // Wide but finite, so samples stay printable and arithmetic in checks stays exact.
  const limit = 1e9;
  const clamp = (n: number) => Math.max(-limit, Math.min(limit, n));
  const any = range.int
    ? fc.integer({
        min: Math.ceil(clamp(range.minExcluded ? range.min + 1 : range.min)),
        max: Math.floor(clamp(range.maxExcluded ? range.max - 1 : range.max)),
      })
    : fc.double({
        min: clamp(range.min),
        max: clamp(range.max),
        minExcluded: range.minExcluded,
        maxExcluded: range.maxExcluded,
        noNaN: true,
        noDefaultInfinity: true,
      });
  if (typeof near !== "number") return any;
  const offset = range.int
    ? fc.integer({ min: -10, max: 10 })
    : fc.double({ min: -10, max: 10, noNaN: true });
  return fc.oneof(
    any,
    offset.map((delta) => near + delta),
  );
}

function stringArbitraries(def: Def, near: unknown): fc.Arbitrary<unknown>[] {
  const format = stringFormat(def);
  const days = fc.integer({ min: -400, max: 400 });
  if (format === "date" || format === "datetime") {
    const any = fc
      .date({
        min: new Date("2000-01-01T00:00:00Z"),
        max: new Date("2040-12-31T00:00:00Z"),
        noInvalidDate: true,
      })
      .map((date) => (format === "date" ? date.toISOString().slice(0, 10) : date.toISOString()));
    const shifted =
      typeof near === "string" && /^\d{4}-\d{2}-\d{2}/.test(near)
        ? [days.map((d) => shiftDays(near, d))]
        : [];
    return [any, ...shifted];
  }
  if (format !== undefined) return [];
  const { min = 0, max = min + 40 } = lengthRange(def);
  const any = fc.string({ minLength: min, maxLength: Math.max(min, Math.min(max, min + 40)) });
  if (typeof near !== "string") return [any];
  // A splice: cut a stretch of the current text and put a few random characters in its place.
  const splice = fc
    .tuple(fc.nat(near.length), fc.nat(near.length), fc.string({ maxLength: 3 }))
    .map(([a, b, text]) => near.slice(0, Math.min(a, b)) + text + near.slice(Math.max(a, b)));
  return [any, splice];
}

function shiftDays(value: string, days: number): string {
  const date = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10) + value.slice(10);
}

// ---- Helpers -----------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function setAt(root: unknown, path: readonly (string | number)[], leaf: unknown): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return leaf;
  if (Array.isArray(root) && typeof head === "number") {
    return root.with(head, setAt(root[head], rest, leaf));
  }
  const object = isPlainObject(root) ? root : {};
  return { ...object, [head]: setAt(object[head], rest, leaf) };
}

/** A key that tells values apart, `undefined` included. */
export function keyOf(value: unknown): string {
  return (
    JSON.stringify(value, (_key, inner) => (inner === undefined ? "\u0000undefined" : inner)) ?? ""
  );
}

/** Up to `count` indexes spread evenly over `length`, the first and last among them. */
function spread(length: number, count: number): number[] {
  if (length <= count) return Array.from({ length }, (_, at) => at);
  if (count <= 1) return count === 1 ? [0] : [];
  return Array.from({ length: count }, (_, at) => Math.round((at * (length - 1)) / (count - 1)));
}

/** Up to `count` items spread evenly over the list, in order. */
function thin<T>(items: readonly T[], count: number): T[] {
  if (items.length <= count) return [...items];
  if (count <= 0) return [];
  return Array.from(
    { length: count },
    (_, at) => items[Math.floor((at * items.length) / count)] as T,
  );
}
