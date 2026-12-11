import { z } from "zod";

/** Extracted values are copied from a source; derived values are written from sources. */
export type FieldKind = "extracted" | "derived";

export interface LeafField<K extends FieldKind = FieldKind, S extends z.ZodType = z.ZodType> {
  readonly kind: K;
  /** Types the value in checks, parses offers, and becomes the offer tool's JSON Schema. */
  readonly schema: S;
}

export type ListParts = Readonly<Record<string, LeafField>>;

/**
 * A list of items whose parts each have their own kind, such as invoice lines with extracted
 * quantities beside a derived description. Built-in checks treat each part of each item as its
 * own value, at the path `field.index.part`; contract checks still cover the list as one field.
 */
export interface ListField<P extends ListParts = ListParts> {
  readonly kind: "list";
  readonly parts: P;
  readonly schema: z.ZodArray<z.ZodObject<{ -readonly [K in keyof P]: P[K]["schema"] }>>;
}

export type Field = LeafField | ListField;
export type Fields = Readonly<Record<string, Field>>;

export type FieldValue<F extends Field> = z.output<F["schema"]>;
export type Values<F extends Fields> = { readonly [K in keyof F]: FieldValue<F[K]> };
export type FieldName<F extends Fields> = keyof F & string;

/**
 * A field with no one right value, or a part of a list's items as `items.task`: what a contract
 * may declare free.
 */
export type FreePath<F extends Fields> = {
  [K in FieldName<F>]: F[K] extends ListField<infer P> ? K | `${K}.${keyof P & string}` : K;
}[FieldName<F>];

/** A field, or a place inside one: `balances.alice`, `lines.2.quantity`. */
export type FieldPath<F extends Fields> = FieldName<F> | `${FieldName<F>}.${string}`;

// biome-ignore lint/suspicious/noExplicitAny: any z.object, whatever its shape
export type ObjectFields = z.ZodObject<any>;

/** The keys of fields given as a `z.object`; nothing for fields given in full. */
export type ShapeKey<D> = D extends z.ZodObject<infer S> ? keyof S & string : never;

/**
 * Fields as a contract holds them. Given as a `z.object`, each key is a derived field of its
 * schema, unless it's among the keys `X` that are extracted.
 */
export type FieldsFrom<D, X extends string> =
  D extends z.ZodObject<infer S>
    ? {
        readonly [K in keyof S & string]: S[K] extends z.ZodType
          ? LeafField<K extends X ? "extracted" : "derived", S[K]>
          : never;
      }
    : D extends Fields
      ? D
      : never;

/** A value copied from a source. Its description is the schema's own `.describe()`. */
export function extracted<S extends z.ZodType>(schema: S): LeafField<"extracted", S> {
  return Object.freeze({ kind: "extracted", schema });
}

/** A value the agent writes from sources. Its description is the schema's own `.describe()`. */
export function derived<S extends z.ZodType>(schema: S): LeafField<"derived", S> {
  return Object.freeze({ kind: "derived", schema });
}

export function list<const P extends ListParts>(
  parts: P,
  options: { readonly description?: string } = {},
): ListField<P> {
  const shape = Object.fromEntries(
    Object.entries(parts).map(([name, part]) => [name, part.schema]),
  );
  const item = z.object(shape) as unknown as z.ZodObject<{
    -readonly [K in keyof P]: P[K]["schema"];
  }>;
  const schema =
    options.description === undefined ? z.array(item) : z.array(item).describe(options.description);
  return Object.freeze({ kind: "list", parts: Object.freeze({ ...parts }), schema });
}

/** The field's description, for `start_run` and the offer tool. */
export function describeField(field: Field): string | undefined {
  return field.schema.description;
}
