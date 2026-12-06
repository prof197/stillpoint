import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, list } from "../contract/index.ts";
import { offerJsonSchema, offerSchema } from "./index.ts";

const contract = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one job.",
  input: z.object({ jobId: z.string() }),
  fields: {
    customer: extracted(z.string().describe("The customer's name as the job record gives it.")),
    total: derived(z.number().int().nonnegative()),
    lines: list(
      {
        sku: extracted(z.string()),
        quantity: extracted(z.number().int().positive()),
        memo: derived(z.string().optional()),
      },
      { description: "One entry per billed line." },
    ),
  },
  checks: [],
});

describe("offerSchema", () => {
  const schema = offerSchema(contract);

  it("accepts a partial offer and defaults citations to none", () => {
    expect(schema.parse({ values: { total: 300 } })).toEqual({
      values: { total: 300 },
      citations: {},
    });
  });

  it("parses every field with its own schema", () => {
    const offer = {
      values: { customer: "Customer 1", total: 300, lines: [{ sku: "SKU-1", quantity: 3 }] },
      citations: { customer: [{ source: "s1", at: "customer" }], lines: [{ source: "s1" }] },
    };
    expect(schema.parse(offer)).toEqual(offer);
    expect(schema.safeParse({ values: { lines: [{ sku: "SKU-1", quantity: 0 }] } }).success).toBe(
      false,
    );
  });

  it("refuses unknown fields, keys beside values, and malformed citations", () => {
    expect(schema.safeParse({ values: { subtotal: 1 } }).success).toBe(false);
    expect(schema.safeParse({ values: {}, total: 300 }).success).toBe(false);
    expect(schema.safeParse({ values: {}, citations: { total: [{ at: "x" }] } }).success).toBe(
      false,
    );
    expect(
      schema.safeParse({ values: {}, citations: { total: [{ source: "s1", page: 2 }] } }).success,
    ).toBe(false);
  });

  it("types the parsed offer from the contract's fields", () => {
    type Parsed = z.output<typeof schema>;
    expectTypeOf<Parsed["values"]["total"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Parsed["values"]["customer"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Parsed["citations"]>().toEqualTypeOf<
      Record<string, { source: string; at?: string | undefined }[]>
    >();
  });
});

describe("offerJsonSchema", () => {
  it("keeps each field's description", () => {
    const json = offerJsonSchema(contract) as {
      properties: { values: { properties: Record<string, { description?: string }> } };
    };
    expect(json.properties.values.properties.customer?.description).toBe(
      "The customer's name as the job record gives it.",
    );
    expect(json.properties.values.properties.lines?.description).toBe("One entry per billed line.");
  });

  it("matches the snapshot", () => {
    expect(offerJsonSchema(contract)).toMatchInlineSnapshot(`
      {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "additionalProperties": false,
        "properties": {
          "citations": {
            "additionalProperties": {
              "items": {
                "additionalProperties": false,
                "properties": {
                  "at": {
                    "description": "Where in the source the value comes from, as a dotted path that starts inside the lookup's result: "donorName" or "lines.2.quantity", not "result.donorName".",
                    "minLength": 1,
                    "type": "string",
                  },
                  "source": {
                    "description": "The sourceId a lookup returned, or a supplied source's id.",
                    "minLength": 1,
                    "type": "string",
                  },
                },
                "required": [
                  "source",
                ],
                "type": "object",
              },
              "type": "array",
            },
            "default": {},
            "propertyNames": {
              "type": "string",
            },
            "type": "object",
          },
          "values": {
            "additionalProperties": false,
            "properties": {
              "customer": {
                "description": "The customer's name as the job record gives it.",
                "type": "string",
              },
              "lines": {
                "description": "One entry per billed line.",
                "items": {
                  "properties": {
                    "memo": {
                      "type": "string",
                    },
                    "quantity": {
                      "exclusiveMinimum": 0,
                      "maximum": 9007199254740991,
                      "type": "integer",
                    },
                    "sku": {
                      "type": "string",
                    },
                  },
                  "required": [
                    "sku",
                    "quantity",
                  ],
                  "type": "object",
                },
                "type": "array",
              },
              "total": {
                "maximum": 9007199254740991,
                "minimum": 0,
                "type": "integer",
              },
            },
            "type": "object",
          },
        },
        "required": [
          "values",
        ],
        "type": "object",
      }
    `);
  });
});
