import { describe, expect, it } from "vitest";
import { z } from "zod";
import { toolsOf } from "./agent.ts";
import { EVAL_CONTRACTS, readInputs } from "./contracts.ts";
import type { JsonObject } from "./providers/adapter.ts";
import { toGeminiSchema } from "./providers/gemini-schema.ts";
import { asGeminiArgs, provenOffer } from "./testing.ts";

const schemaOf = (type: z.ZodType) => {
  const { $schema: _, ...rest } = z.toJSONSchema(type, { io: "input" }) as JsonObject;
  return rest;
};

describe("toGeminiSchema", () => {
  it("turns a map into a list of entries, and decodes the entries back", () => {
    const { schema, decode } = toGeminiSchema(
      schemaOf(z.object({ balances: z.record(z.string(), z.number().int()) })),
    );
    expect(schema).toEqual({
      type: "OBJECT",
      properties: {
        balances: {
          type: "ARRAY",
          description: "Given as a list of entries, each a key and its value; no key twice.",
          items: {
            type: "OBJECT",
            properties: { key: { type: "STRING", minLength: "1" }, value: { type: "INTEGER" } },
            required: ["key", "value"],
            propertyOrdering: ["key", "value"],
          },
        },
      },
      required: ["balances"],
      propertyOrdering: ["balances"],
    });
    expect(
      decode({
        balances: [
          { key: "Ann Sample", value: -500 },
          { key: "Bo Sample", value: 500 },
        ],
      }),
    ).toEqual({ balances: { "Ann Sample": -500, "Bo Sample": 500 } });
  });

  it("leaves a map the model didn't send as entries for the offer's checks to refuse", () => {
    const { decode } = toGeminiSchema(schemaOf(z.record(z.string(), z.string())));
    expect(decode({ a: "b" })).toEqual({ a: "b" });
    expect(decode([{ value: "no key" }])).toEqual([{ value: "no key" }]);
  });

  it("keeps an integer's bounds as Gemini can say them", () => {
    const { schema } = toGeminiSchema(
      schemaOf(
        z.object({
          positive: z.number().int().positive(),
          any: z.number().int(),
          capped: z.number().int().min(0).max(10),
          ratio: z.number().gt(0),
        }),
      ),
    );
    const properties = schema.properties as Record<string, JsonObject>;
    expect(properties.positive).toEqual({ type: "INTEGER", minimum: 1 });
    expect(properties.any).toEqual({ type: "INTEGER" });
    expect(properties.capped).toEqual({ type: "INTEGER", minimum: 0, maximum: 10 });
    expect(properties.ratio).toEqual({ type: "NUMBER", description: "Greater than 0." });
  });

  it("gives counts as strings, nullable for a null option, and an enum for a const", () => {
    const { schema } = toGeminiSchema(
      schemaOf(
        z.object({
          tags: z.array(z.string().min(2)).min(1).max(3),
          note: z.string().nullable(),
          kind: z.literal("closing"),
          day: z.iso.date(),
        }),
      ),
    );
    const properties = schema.properties as Record<string, JsonObject>;
    expect(properties.tags).toEqual({
      type: "ARRAY",
      items: { type: "STRING", minLength: "2" },
      minItems: "1",
      maxItems: "3",
    });
    expect(properties.note).toEqual({ type: "STRING", nullable: true });
    expect(properties.kind).toEqual({ type: "STRING", enum: ["closing"] });
    expect(properties.day).toMatchObject({ type: "STRING", format: "date" });
    expect(properties.day?.pattern).toBeUndefined();
  });

  it("refuses a keyword it can't express rather than drop the rule", () => {
    expect(() => toGeminiSchema({ type: "string", contentEncoding: "base64" })).toThrow(
      /can't express "contentEncoding"/,
    );
    expect(() => toGeminiSchema({ not: { type: "string" } })).toThrow(/can't express "not"/);
  });

  for (const entry of EVAL_CONTRACTS) {
    it(`converts every ${entry.contract.name} tool, and an offer survives the round trip`, async () => {
      for (const tool of toolsOf(entry.contract)) {
        expect(() => toGeminiSchema(tool.parameters)).not.toThrow();
      }
      const submit = toolsOf(entry.contract).at(-1);
      if (submit === undefined) throw new Error("No tools");
      const { decode } = toGeminiSchema(submit.parameters);
      for (const input of readInputs(entry)) {
        const { offer } = await provenOffer(entry.contract, input);
        expect(decode(asGeminiArgs(entry.contract, offer))).toEqual(offer);
      }
    });
  }
});
