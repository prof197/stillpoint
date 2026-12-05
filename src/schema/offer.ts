import { z } from "zod";
import { type AnyContract, citationSchema, type Fields } from "../contract/index.ts";

/** Each field's own schema, made optional, because an offer may carry only some fields. */
export type OfferValuesShape<F extends Fields> = {
  -readonly [K in keyof F]: z.ZodOptional<F[K]["schema"]>;
};

export type OfferSchema<F extends Fields> = z.ZodObject<
  {
    values: z.ZodObject<OfferValuesShape<F>, z.core.$strict>;
    citations: z.ZodDefault<z.ZodRecord<z.ZodString, z.ZodArray<typeof citationSchema>>>;
  },
  z.core.$strict
>;

/**
 * The `offer` tool's arguments, less the run id the server adds. The field schemas are the same
 * objects the checks are typed by and validation parses with, so the agent is shown exactly the
 * shape that will be enforced. Both levels are strict: a misspelled field or a value put beside
 * `values` instead of inside it should fail where the agent can see it, not be dropped.
 */
export function offerSchema<C extends AnyContract>(contract: C): OfferSchema<C["fields"]> {
  const values = Object.fromEntries(
    Object.entries(contract.fields).map(([name, field]) => [name, field.schema.optional()]),
  );
  return z.strictObject({
    values: z.strictObject(values),
    citations: z.record(z.string(), z.array(citationSchema)).default({}),
  }) as unknown as OfferSchema<C["fields"]>;
}

/** The JSON Schema of what an agent may send, so defaulted keys are not required. */
export function offerJsonSchema(contract: AnyContract): z.core.JSONSchema.JSONSchema {
  return z.toJSONSchema(offerSchema(contract), { io: "input" });
}
