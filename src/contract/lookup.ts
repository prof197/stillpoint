import type { z } from "zod";

/**
 * A tool the contract serves, such as a directory search. Every call is recorded as a source,
 * and checks read those recordings rather than calling the lookup again.
 */
export interface Lookup<
  N extends string = string,
  A extends z.ZodType = z.ZodType,
  R extends z.ZodType = z.ZodType,
> {
  readonly name: N;
  readonly description: string;
  /** The arguments the agent passes. */
  readonly input: A;
  /** The result, parsed before it is recorded. */
  readonly output: R;
  run(args: z.output<A>): z.input<R> | Promise<z.input<R>>;
}

/**
 * A lookup declared by its key in a contract's `lookups` object, which names it. Its
 * description, what an agent reads about the tool, defaults to that name.
 */
export interface KeyedLookup<A extends z.ZodType = z.ZodType, R extends z.ZodType = z.ZodType> {
  readonly description?: string;
  readonly input: A;
  readonly output: R;
  run(args: z.output<A>): z.input<R> | Promise<z.input<R>>;
}

// biome-ignore lint/suspicious/noExplicitAny: any lookup, whatever its schemas
export type AnyLookup = Lookup<string, any, any>;
// biome-ignore lint/suspicious/noExplicitAny: any keyed lookup, whatever its schemas
export type AnyKeyedLookup = KeyedLookup<any, any>;
/** A contract's lookups as an object: each key names the lookup it holds. */
export type KeyedLookups = Readonly<Record<string, AnyKeyedLookup>>;
export type LookupArgs<L extends AnyLookup> = z.output<L["input"]>;
export type LookupResult<L extends AnyLookup> = z.output<L["output"]>;
export type LookupNamed<L extends readonly AnyLookup[], N extends string> = Extract<
  L[number],
  { readonly name: N }
>;

/** The lookups a contract declares, as the list it serves: an object's keys become names. */
export type LookupsFrom<D> = D extends readonly AnyLookup[]
  ? D
  : D extends KeyedLookups
    ? readonly {
        [K in keyof D & string]: Lookup<K, D[K]["input"], D[K]["output"]>;
      }[keyof D & string][]
    : never;

/** Contract names: lower snake case, as tool names and population keys carry them. */
export const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
/** Lookup names and check ids: lower camel or snake case, so an object's keys can be them. */
export const ID_PATTERN = /^[a-z][A-Za-z0-9_]*$/;

/**
 * A lookup for a contract's `lookups` object: the schemas of its arguments and its result, and
 * the function that answers it. The key it's declared under names it.
 */
export function lookup<A extends z.ZodType, R extends z.ZodType>(
  input: A,
  output: R,
  run: (args: z.output<A>) => z.input<R> | Promise<z.input<R>>,
  description?: string,
): KeyedLookup<A, R>;
/** A lookup for a contract's `lookups` list, which carries its own name and description. */
export function lookup<const N extends string, A extends z.ZodType, R extends z.ZodType>(
  definition: Lookup<N, A, R>,
): Lookup<N, A, R>;
export function lookup(
  first: AnyLookup | z.ZodType,
  output?: z.ZodType,
  run?: (args: unknown) => unknown,
  description?: string,
): AnyLookup | AnyKeyedLookup {
  if (isSchema(first)) {
    if (!isSchema(output)) throw new Error("A lookup's result must be a Zod schema.");
    if (typeof run !== "function") throw new Error("A lookup needs a function to answer it.");
    if (description !== undefined && (typeof description !== "string" || description === "")) {
      throw new Error("A lookup's description must be text.");
    }
    return Object.freeze({
      input: first,
      output,
      run,
      ...(description === undefined ? {} : { description }),
    });
  }
  if (!ID_PATTERN.test(first.name)) {
    throw new Error(`Lookup name "${first.name}" must be lower camel or snake case.`);
  }
  return Object.freeze({ ...first });
}

/** A Zod schema, told apart from a lookup's definition, which has no parse of its own. */
export function isSchema(value: unknown): value is z.ZodType {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { safeParse?: unknown }).safeParse === "function"
  );
}
