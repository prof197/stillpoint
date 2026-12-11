import type { z } from "zod";
import type { AnyContract, AnyLookup, LookupNamed } from "../contract/index.ts";
import type { LookupCallResult } from "../loop/index.ts";

/**
 * Each of a contract's lookups by name, as a short fulfiller calls it: `read.<name>(args)`
 * returns the result its lookup's output schema parses, and the call is recorded as a source of
 * the run.
 */
export type Readers<L extends readonly AnyLookup[]> = {
  readonly [N in L[number]["name"]]: (
    args: z.input<LookupNamed<L, N>["input"]>,
  ) => Promise<z.output<LookupNamed<L, N>["output"]>>;
};

/**
 * The readers for one attempt of a run. `lookup` is the attempt's own call, which records the
 * source; a failed lookup throws, as a missing result can't be read.
 */
export function readersFor<C extends AnyContract>(
  contract: C,
  lookup: (name: string, args: unknown) => Promise<LookupCallResult>,
): Readers<C["lookups"]> {
  const readers: Record<string, (args: unknown) => Promise<unknown>> = {};
  for (const declared of contract.lookups) {
    readers[declared.name] = async (args) => {
      const { result } = await lookup(declared.name, args);
      // The loop records the result as the lookup returned it; parsed, it's the value a check
      // reads from `recorded`, with the schema's defaults and transforms applied.
      return declared.output.parse(result);
    };
  }
  return Object.freeze(readers) as Readers<C["lookups"]>;
}
