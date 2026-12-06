import type { Json, JsonObject } from "./adapter.ts";

/**
 * Gemini's function declarations take their parameters in its own Schema type, a subset of
 * OpenAPI 3.0: types in capitals, `nullable` rather than a null type, no `additionalProperties`,
 * no `exclusiveMinimum`, and no `propertyNames`. So a JSON Schema is converted, and where the
 * subset can't say something the conversion changes the shape rather than drop the rule:
 *
 * - A map (an object with `additionalProperties` and no `properties`, such as the expense
 *   split's balances, or every offer's citations) becomes a list of `{key, value}` entries,
 *   and `decode` turns the model's entries back into the object the contract expects.
 * - An integer's `exclusiveMinimum` becomes the `minimum` above it; a number's is said in the
 *   description.
 * - Bounds of plus or minus 2^53 - 1, which Zod puts on every integer, are left off: they say
 *   nothing a model needs, and Gemini reads `minimum` as a double anyway.
 * - `$schema`, `default` and `propertyNames` are left off; `default` is documentation only there.
 *
 * Any keyword not listed here is refused, so a contract whose schema uses one fails loudly at
 * conversion instead of reaching the model with a rule silently dropped.
 */

export type GeminiSchema = JsonObject;

/** How a converted value maps back: entries to an object, at any depth. */
type Decoder =
  | { readonly kind: "same" }
  | { readonly kind: "object"; readonly properties: Readonly<Record<string, Decoder>> }
  | { readonly kind: "array"; readonly items: Decoder }
  | { readonly kind: "map"; readonly values: Decoder }
  | { readonly kind: "any"; readonly options: readonly Decoder[] };

export interface Converted {
  readonly schema: GeminiSchema;
  /** Turns a value shaped by `schema` back into one shaped by the original JSON Schema. */
  readonly decode: (value: unknown) => unknown;
}

const SAFE = Number.MAX_SAFE_INTEGER;

const KNOWN = new Set([
  "$schema",
  "type",
  "description",
  "title",
  "properties",
  "required",
  "additionalProperties",
  "propertyNames",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "anyOf",
  "oneOf",
  "default",
]);

export function toGeminiSchema(schema: JsonObject): Converted {
  const [converted, decoder] = convert(schema, "");
  return { schema: converted, decode: (value) => decode(value, decoder) };
}

function convert(node: JsonObject, at: string): [GeminiSchema, Decoder] {
  for (const key of Object.keys(node)) {
    if (!KNOWN.has(key)) throw new Error(`Gemini's schema can't express "${key}" at ${at || "/"}`);
  }
  const description = typeof node.description === "string" ? node.description : undefined;
  const withDescription = (schema: GeminiSchema, extra?: string): GeminiSchema => {
    const text = [description, extra].filter((part) => part !== undefined).join(" ");
    return text === "" ? schema : { ...schema, description: text };
  };

  const union = node.anyOf ?? node.oneOf;
  if (union !== undefined) {
    const options = asArray(union, at).map((option) => asObject(option, at));
    const nonNull = options.filter((option) => option.type !== "null");
    const converted = nonNull.map((option, i) => convert(option, `${at}/anyOf/${i}`));
    const nullable = nonNull.length < options.length;
    const only = converted[0];
    if (converted.length === 1 && only !== undefined) {
      const [schema, decoder] = only;
      return [withDescription({ ...schema, ...(nullable ? { nullable: true } : {}) }), decoder];
    }
    return [
      withDescription({
        anyOf: converted.map(([schema]) => schema),
        ...(nullable ? { nullable: true } : {}),
      }),
      { kind: "any", options: converted.map(([, decoder]) => decoder) },
    ];
  }

  // A nullable type can also come as a list of types, one of them null.
  if (Array.isArray(node.type)) {
    const types = node.type.filter((type) => type !== "null");
    const [only] = types;
    if (types.length !== 1 || only === undefined) {
      throw new Error(
        `Gemini's schema can't express type ${JSON.stringify(node.type)} at ${at || "/"}`,
      );
    }
    const [schema, decoder] = convert({ ...node, type: only }, at);
    return [types.length < node.type.length ? { ...schema, nullable: true } : schema, decoder];
  }

  if (node.const !== undefined) {
    if (typeof node.const !== "string") throw new Error(`Only a string const converts, at ${at}`);
    return [withDescription({ type: "STRING", enum: [node.const] }), { kind: "same" }];
  }

  switch (node.type) {
    case "object": {
      const properties = node.properties === undefined ? undefined : asObject(node.properties, at);
      const extra = node.additionalProperties;
      if (properties === undefined && typeof extra === "object" && extra !== null) {
        const [value, values] = convert(asObject(extra, at), `${at}/additionalProperties`);
        const entry: GeminiSchema = {
          type: "OBJECT",
          properties: { key: { type: "STRING", minLength: "1" }, value },
          required: ["key", "value"],
          propertyOrdering: ["key", "value"],
        };
        return [
          withDescription(
            { type: "ARRAY", items: entry },
            "Given as a list of entries, each a key and its value; no key twice.",
          ),
          { kind: "map", values },
        ];
      }
      const converted = Object.entries(properties ?? {}).map(
        ([name, child]) =>
          [name, convert(asObject(child, at), `${at}/properties/${name}`)] as const,
      );
      const required = node.required === undefined ? [] : asArray(node.required, at);
      return [
        withDescription({
          type: "OBJECT",
          properties: Object.fromEntries(converted.map(([name, [schema]]) => [name, schema])),
          ...(required.length > 0 ? { required } : {}),
          propertyOrdering: converted.map(([name]) => name),
        }),
        {
          kind: "object",
          properties: Object.fromEntries(converted.map(([name, [, decoder]]) => [name, decoder])),
        },
      ];
    }
    case "array": {
      const [items, decoder] =
        node.items === undefined
          ? [{ type: "STRING" } as GeminiSchema, { kind: "same" } as Decoder]
          : convert(asObject(node.items, at), `${at}/items`);
      return [
        withDescription({
          type: "ARRAY",
          items,
          ...count("minItems", node.minItems),
          ...count("maxItems", node.maxItems),
        }),
        { kind: "array", items: decoder },
      ];
    }
    case "string": {
      // A format says what the pattern would, and Gemini reads `date` and `date-time` itself.
      const pattern =
        node.format === undefined && typeof node.pattern === "string"
          ? { pattern: node.pattern }
          : {};
      return [
        withDescription({
          type: "STRING",
          ...(typeof node.format === "string" ? { format: node.format } : {}),
          ...(Array.isArray(node.enum) ? { enum: node.enum } : {}),
          ...count("minLength", node.minLength),
          ...count("maxLength", node.maxLength),
          ...pattern,
        }),
        { kind: "same" },
      ];
    }
    case "integer":
    case "number": {
      const integer = node.type === "integer";
      const bounds: GeminiSchema = {};
      let note: string | undefined;
      const above = numberOr(node.exclusiveMinimum);
      const below = numberOr(node.exclusiveMaximum);
      const min = numberOr(node.minimum);
      const max = numberOr(node.maximum);
      if (min !== undefined && Math.abs(min) < SAFE) bounds.minimum = min;
      if (max !== undefined && Math.abs(max) < SAFE) bounds.maximum = max;
      if (above !== undefined) {
        if (integer) bounds.minimum = above + 1;
        else note = `Greater than ${above}.`;
      }
      if (below !== undefined) {
        if (integer) bounds.maximum = below - 1;
        else note = [note, `Less than ${below}.`].filter(Boolean).join(" ");
      }
      return [
        withDescription({ type: integer ? "INTEGER" : "NUMBER", ...bounds }, note),
        { kind: "same" },
      ];
    }
    case "boolean":
      return [withDescription({ type: "BOOLEAN" }), { kind: "same" }];
    default:
      throw new Error(
        `Gemini's schema can't express type ${JSON.stringify(node.type)} at ${at || "/"}`,
      );
  }
}

function decode(value: unknown, decoder: Decoder): unknown {
  switch (decoder.kind) {
    case "same":
      return value;
    case "array":
      return Array.isArray(value) ? value.map((item) => decode(item, decoder.items)) : value;
    case "object": {
      if (!isRecord(value)) return value;
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => {
          const inner = decoder.properties[key];
          return [key, inner === undefined ? child : decode(child, inner)];
        }),
      );
    }
    case "map": {
      // Anything but a list of entries is left as it came, for the offer's own checks to refuse.
      if (!Array.isArray(value) || !value.every((e) => isRecord(e) && typeof e.key === "string")) {
        return value;
      }
      const out: Record<string, unknown> = {};
      for (const entry of value as { key: string; value: unknown }[]) {
        out[entry.key] = decode(entry.value, decoder.values);
      }
      return out;
    }
    case "any": {
      // Options that need no decoding are the common case; with more, the first that changes
      // the value is the one it was shaped by.
      for (const option of decoder.options) {
        const decoded = decode(value, option);
        if (decoded !== value) return decoded;
      }
      return value;
    }
  }
}

/** Gemini documents its counts as strings (int64 in JSON). */
function count(key: string, value: Json | undefined): GeminiSchema {
  return typeof value === "number" ? { [key]: String(value) } : {};
}

function numberOr(value: Json | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function asObject(value: Json | undefined, at: string): JsonObject {
  if (!isRecord(value)) throw new Error(`Expected a schema object at ${at || "/"}`);
  return value as JsonObject;
}

function asArray(value: Json | undefined, at: string): Json[] {
  if (!Array.isArray(value)) throw new Error(`Expected an array at ${at || "/"}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
