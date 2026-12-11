import type { z } from "zod";
import type {
  AnyContract,
  AnyLookup,
  Citation,
  Citations,
  FieldName,
  Fields,
  LookupNamed,
} from "../contract/index.ts";
import type { LookupCallResult } from "../loop/index.ts";

/**
 * Each of a contract's lookups by name, as a short fulfiller calls it: `read.<name>(args)`
 * returns the result its lookup's output schema parses, and the call is recorded as a source of
 * the run, which `cite` finds again by the object returned.
 */
export type Readers<L extends readonly AnyLookup[]> = {
  readonly [N in L[number]["name"]]: (
    args: z.input<LookupNamed<L, N>["input"]>,
  ) => Promise<z.output<LookupNamed<L, N>["output"]>>;
};

/**
 * Citations by the results `read` returned, by field: a whole result, or a list of them. The
 * object itself says where it came from, so no source id is written out.
 */
export type Cite<F extends Fields> = {
  readonly [K in FieldName<F>]?: object | readonly object[];
};

// Which source each object `read` returned was recorded as. Weak, so a result the fulfiller
// drops is collected; keyed by identity, so only the very object read returned resolves, never
// an equal copy or an object nested inside it, whose place in the result isn't known.
const readFrom = new WeakMap<object, { readonly runId: string; readonly sourceId: string }>();

/**
 * The readers for one attempt of a run. `lookup` is the attempt's own call, which records the
 * source; a failed lookup throws, as a missing result can't be read.
 */
export function readersFor<C extends AnyContract>(
  contract: C,
  runId: string,
  lookup: (name: string, args: unknown) => Promise<LookupCallResult>,
): Readers<C["lookups"]> {
  const readers: Record<string, (args: unknown) => Promise<unknown>> = {};
  for (const declared of contract.lookups) {
    readers[declared.name] = async (args) => {
      const { sourceId, result } = await lookup(declared.name, args);
      // The loop records the result as the lookup returned it; parsed, it's the value a check
      // reads from `recorded`, with the schema's defaults and transforms applied, and a fresh
      // object for this call alone.
      const parsed: unknown = declared.output.parse(result);
      if (typeof parsed === "object" && parsed !== null) {
        readFrom.set(parsed, { runId, sourceId });
      }
      return parsed;
    };
  }
  return Object.freeze(readers) as Readers<C["lookups"]>;
}

/**
 * The citations an offer sends: those given by source id, with `cite`'s results resolved to the
 * sources they were read from, each field's citations added up. A value `read` didn't return in
 * this run, or one that isn't an object, can't be resolved, and is refused by field.
 */
export function citationsFrom(
  contract: AnyContract,
  runId: string,
  cite: Readonly<Record<string, unknown>> | undefined,
  citations: Citations | undefined,
): Record<string, Citation[]> {
  const merged: Record<string, Citation[]> = {};
  for (const [path, given] of Object.entries(citations ?? {})) merged[path] = [...given];
  for (const [field, value] of Object.entries(cite ?? {})) {
    if (value === undefined) continue;
    if (!Object.hasOwn(contract.fields, field)) {
      throw new Error(`cite names "${field}", which isn't a field of ${contract.name}`);
    }
    // A lookup whose result is a list is one result, cited whole; any other list is results,
    // but an empty one would cite nothing while looking like it cited a part of a result.
    const results =
      Array.isArray(value) && !readFrom.has(value) && value.length > 0 ? value : [value];
    const list = merged[field] ?? [];
    for (const result of results as unknown[]) {
      const source = sourceOf(field, result, runId);
      if (!list.some((citation) => citation.source === source && citation.at === undefined)) {
        list.push({ source });
      }
    }
    merged[field] = list;
  }
  return merged;
}

function sourceOf(field: string, result: unknown, runId: string): string {
  if (typeof result !== "object" || result === null) {
    // Two equal strings or numbers are the same value, so nothing tells which read gave it.
    throw new Error(
      `cite.${field} is ${result === null ? "null" : `a ${typeof result}`}, which can't be traced to the read that returned it; cite it through citations, by the source id the lookup helper returns`,
    );
  }
  const read = readFrom.get(result);
  if (read === undefined || read.runId !== runId) {
    throw new Error(
      `cite.${field} isn't a result read returned in this run; cite a part of a result, or any other source, through citations, by its source id with the path inside it as at`,
    );
  }
  return read.sourceId;
}
