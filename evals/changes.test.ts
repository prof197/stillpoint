import { extracted, list } from "stillpoint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type ChangeLimits,
  changesOf,
  DEFAULT_LIMITS,
  keyOf,
  LONG_TEXT,
  type Pool,
  poolOf,
  shiftedDates,
} from "./changes.ts";

const noPool: Pool = { strings: [], numbers: [] };

function changes(schema: z.ZodType, value: unknown, pool = noPool, limits?: ChangeLimits) {
  const result = changesOf(schema, value, pool, limits);
  // Every change is schema-valid, new, and distinct from the others.
  for (const change of result) expect(schema.safeParse(change).success).toBe(true);
  expect(result.map(keyOf)).not.toContain(keyOf(value));
  expect(new Set(result.map(keyOf)).size).toBe(result.length);
  return result;
}

describe("changesOf", () => {
  it("moves a number by one, doubles it, scales it, zeroes and negates it", () => {
    const result = changes(z.number(), 7);
    for (const near of [8, 6, 14, 700, 0, -7]) expect(result).toContain(near);
  });

  it("keeps numbers within the schema's bounds and integer format", () => {
    const result = changes(z.number().int().positive().max(10), 3);
    expect(result).toEqual(expect.arrayContaining([4, 2, 6, 1, 10]));
    expect(
      result.every((n) => Number.isInteger(n) && (n as number) > 0 && (n as number) <= 10),
    ).toBe(true);
  });

  it("edits a string: empty, truncated, extended, a character deleted or replaced, very long", () => {
    const result = changes(z.string(), "Ada Lovelace") as string[];
    expect(result).toEqual(
      expect.arrayContaining([
        "",
        "Ada Lo",
        "Ada Lovelace and more",
        "da Lovelace",
        "Ada Lovelac",
        "Ada Loxelace",
      ]),
    );
    expect(result.some((s) => s.length > LONG_TEXT && s.startsWith("Ada Lovelace"))).toBe(true);
  });

  it("swaps in other strings and numbers from the pool", () => {
    const pool = poolOf([{ owner: "Grace", note: "Ada" }, [3, 4]]);
    expect(pool).toEqual({ strings: ["owner", "Grace", "note", "Ada"], numbers: [3, 4] });
    expect(changes(z.string(), "Ada", pool)).toEqual(expect.arrayContaining(["owner", "Grace"]));
    expect(changes(z.number(), 3, pool)).toContain(4);
  });

  it("raises a number written inside text, such as an amount in a letter", () => {
    expect(changes(z.string(), "Thank you for $250 on 3 May")).toEqual(
      expect.arrayContaining(["Thank you for $251 on 3 May", "Thank you for $250 on 4 May"]),
    );
  });

  it("moves an ISO date a day and many days either way", () => {
    const result = changes(z.iso.date(), "2026-03-01");
    expect(result).toEqual(
      expect.arrayContaining([
        "2026-02-28",
        "2026-03-02",
        "2026-01-30",
        "2027-03-01",
        "2025-03-01",
      ]),
    );
  });

  it("moves the date of a date-time and keeps its time", () => {
    expect(shiftedDates("2026-03-01T09:30:00Z")).toContain("2026-03-02T09:30:00Z");
    const result = changes(z.iso.datetime(), "2026-03-01T09:30:00Z");
    expect(result).toContain("2026-02-28T09:30:00Z");
  });

  it("flips a boolean and picks the other entries of an enum", () => {
    expect(changes(z.boolean(), true)).toContain(false);
    expect(changes(z.enum(["low", "mid", "high"]), "mid")).toEqual(
      expect.arrayContaining(["low", "high"]),
    );
    expect(changes(z.literal("only"), "only")).toEqual([]);
  });

  it("drops an optional value and nulls a nullable one", () => {
    expect(changes(z.string().optional(), "a")).toContain(undefined);
    expect(changes(z.number().nullable(), 1)).toContain(null);
    expect(changes(z.number().default(1), 1)).toContain(2);
  });

  it("removes, duplicates, adds and reorders list items, and changes one part of one item", () => {
    const lines = list({
      description: extracted(z.string().min(1)),
      quantity: extracted(z.number().int().positive()),
    });
    const value = [
      { description: "Bolts", quantity: 3 },
      { description: "Nuts", quantity: 5 },
    ];
    const result = changes(lines.schema, value);
    const [bolts, nuts] = value;
    expect(result).toEqual(
      expect.arrayContaining([
        [nuts],
        [bolts, bolts, nuts],
        [nuts, bolts],
        [{ description: "Bolts", quantity: 4 }, nuts],
        [bolts, { description: "Nut", quantity: 5 }],
      ]),
    );
    expect(
      result.some(
        (items) =>
          (items as unknown[]).length === 3 &&
          keyOf((items as unknown[])[2]) !== keyOf(nuts) &&
          keyOf((items as unknown[])[2]) !== keyOf(bolts),
      ),
    ).toBe(true);
  });

  it("removes, adds and renames record keys, and changes one value", () => {
    const pool = poolOf([["carol"]]);
    const result = changes(z.record(z.string(), z.number().int()), { alice: 500, bob: -500 }, pool);
    expect(result).toEqual(
      expect.arrayContaining([
        { bob: -500 },
        { carol: 500, bob: -500 },
        { alice: 500, bob: -500, carol: 500 },
        { alice: 501, bob: -500 },
        { alice: 500, bob: -499 },
      ]),
    );
  });

  it("removes an optional property of an object and changes the others", () => {
    const schema = z.object({ from: z.string(), cents: z.number(), note: z.string().optional() });
    const result = changes(schema, { from: "a", cents: 100, note: "n" });
    expect(result).toEqual(
      expect.arrayContaining([
        { from: "a", cents: 100 },
        { from: "a", cents: 101, note: "n" },
      ]),
    );
  });

  it("adds fast-check samples beyond the deterministic edits", () => {
    const limits = { ...DEFAULT_LIMITS, wholeSamples: 0, leafSamples: 0 };
    const deterministic = changes(z.number().int(), 5, noPool, limits);
    const all = changes(z.number().int(), 5);
    expect(all.length).toBeGreaterThan(deterministic.length);
    expect(all.slice(0, deterministic.length)).toEqual(deterministic);
  });

  it("returns the same changes on every call", () => {
    const schema = z.array(z.object({ owner: z.string(), due: z.iso.date().optional() }));
    const value = [{ owner: "Ada", due: "2026-03-01" }];
    expect(changesOf(schema, value, noPool)).toEqual(changesOf(schema, value, noPool));
  });

  it("stays within the limit, keeping edits from every part of the value", () => {
    const schema = z.array(z.object({ a: z.string(), b: z.number() }));
    const value = Array.from({ length: 30 }, (_, at) => ({ a: `item ${at}`, b: at }));
    const pool = poolOf([value]);
    const limits = { ...DEFAULT_LIMITS, max: 50 };
    const result = changes(schema, value, pool, limits);
    expect(result).toHaveLength(50);
    expect(result).toContainEqual(value.slice(1));
    expect(result.some((items) => keyOf((items as unknown[])[29]) !== keyOf(value[29]))).toBe(true);
  });
});
