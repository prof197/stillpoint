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

// biome-ignore lint/suspicious/noExplicitAny: any lookup, whatever its schemas
export type AnyLookup = Lookup<string, any, any>;
export type LookupArgs<L extends AnyLookup> = z.output<L["input"]>;
export type LookupResult<L extends AnyLookup> = z.output<L["output"]>;
export type LookupNamed<L extends readonly AnyLookup[], N extends string> = Extract<
  L[number],
  { readonly name: N }
>;

export const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export function lookup<const N extends string, A extends z.ZodType, R extends z.ZodType>(
  definition: Lookup<N, A, R>,
): Lookup<N, A, R> {
  if (!NAME_PATTERN.test(definition.name)) {
    throw new Error(`Lookup name "${definition.name}" must be lower snake case.`);
  }
  return Object.freeze({ ...definition });
}
