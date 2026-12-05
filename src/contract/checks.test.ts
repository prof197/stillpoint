import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  BUILTIN_CHECK_IDS,
  type Check,
  type CheckContext,
  derived,
  describeField,
  extracted,
  findingPaths,
  type Lookup,
  list,
  type Values,
} from "./index.ts";

const fields = {
  letter: derived(z.string().describe("The letter, ready to send.")),
  giftCents: extracted(z.number().int().positive()),
};
type Fields = typeof fields;
type GetGift = Lookup<"find_gift", z.ZodObject<{ giftId: z.ZodString }>, z.ZodString>;

describe("field types", () => {
  it("types values from each field's schema", () => {
    expectTypeOf<Values<Fields>>().toEqualTypeOf<{
      readonly letter: string;
      readonly giftCents: number;
    }>();
  });

  it("types list fields as arrays of their parts", () => {
    const lines = list({
      description: extracted(z.string()),
      quantity: extracted(z.number().int().positive()),
      note: derived(z.string().optional()),
    });
    expectTypeOf<Values<{ lines: typeof lines }>["lines"]>().toEqualTypeOf<
      { description: string; quantity: number; note?: string | undefined }[]
    >();
    expect(lines.schema.parse([{ description: "Bolts", quantity: 3 }])).toEqual([
      { description: "Bolts", quantity: 3 },
    ]);
    expect(lines.parts.quantity.kind).toBe("extracted");
  });

  it("takes each description from the schema", () => {
    expect(describeField(fields.letter)).toBe("The letter, ready to send.");
    expect(describeField(fields.giftCents)).toBeUndefined();
    expect(describeField(list({ a: derived(z.string()) }, { description: "Items." }))).toBe(
      "Items.",
    );
  });
});

describe("check types", () => {
  type FieldCheck = Check<Fields, { giftId: string }, readonly [GetGift]>;

  it("lets a blocker gate", () => {
    expectTypeOf({
      id: "names_amount",
      severity: "blocker",
      gate: true,
      covers: ["letter", "giftCents"],
      run: () => [],
    } as const).toExtend<FieldCheck>();
  });

  it("refuses gate on a flag or info check", () => {
    expectTypeOf({
      id: "long",
      severity: "flag",
      gate: true,
      covers: ["letter"],
      run: () => [],
    } as const).not.toExtend<FieldCheck>();
    expectTypeOf({
      id: "long",
      severity: "info",
      gate: false,
      covers: ["letter"],
      run: () => [],
    } as const).not.toExtend<FieldCheck>();
  });

  it("types covers against the field names", () => {
    expectTypeOf<FieldCheck["covers"]>().toEqualTypeOf<readonly ("letter" | "giftCents")[]>();
  });

  it("gives checks the run's input, start time and recorded lookups, and no clock", () => {
    type Context = CheckContext<{ giftId: string }, readonly [GetGift]>;
    expectTypeOf<Context["input"]>().toEqualTypeOf<{ giftId: string }>();
    expectTypeOf<Context["startedAt"]>().toEqualTypeOf<string>();
    expectTypeOf<ReturnType<Context["recorded"]>[number]["result"]>().toEqualTypeOf<string>();
    expectTypeOf<keyof Context>().toEqualTypeOf<"input" | "startedAt" | "sources" | "recorded">();
  });

  it("keeps a specific check assignable to the general Check type", () => {
    expectTypeOf<FieldCheck>().toExtend<Check>();
  });
});

describe("findings", () => {
  it("normalizes one path or several to a list", () => {
    expect(findingPaths("letter")).toEqual(["letter"]);
    expect(findingPaths(["letter", "goodsCents"])).toEqual(["letter", "goodsCents"]);
  });

  it("reserves the built-in check ids", () => {
    expect([...BUILTIN_CHECK_IDS]).toEqual([
      "schema",
      "cites_recorded_source",
      "extracted_matches_source",
      "derived_has_citation",
    ]);
  });
});
