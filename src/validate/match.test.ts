import { describe, expect, it } from "vitest";
import { containsWhole, deepEqual, matchesCited } from "./match.ts";
import { resolvePath } from "./paths.ts";

describe("deepEqual", () => {
  it("compares primitives by value, NaN included", () => {
    expect(deepEqual(3, 3)).toBe(true);
    expect(deepEqual("a", "a")).toBe(true);
    expect(deepEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(deepEqual(0, -0)).toBe(true);
    expect(deepEqual(3, "3")).toBe(false);
    expect(deepEqual(null, undefined)).toBe(false);
  });

  it("compares objects by their keys, in any order, and arrays item by item", () => {
    expect(deepEqual({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(deepEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(deepEqual([1, 2], [2, 1])).toBe(false);
    expect(deepEqual([1], { 0: 1 })).toBe(false);
    expect(deepEqual({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);
  });

  it("treats a key holding undefined as absent, as JSON would", () => {
    expect(deepEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });

  it("compares dates by time", () => {
    expect(deepEqual(new Date("2026-01-01"), new Date("2026-01-01"))).toBe(true);
    expect(deepEqual(new Date("2026-01-01"), new Date("2026-01-02"))).toBe(false);
    expect(deepEqual(new Date("2026-01-01"), {})).toBe(false);
  });
});

describe("matchesCited", () => {
  it("needs a cited node that isn't text to equal the value exactly", () => {
    expect(
      matchesCited({ city: "Springfield", zip: "00001" }, { zip: "00001", city: "Springfield" }),
    ).toBe(true);
    expect(matchesCited(12, 12)).toBe(true);
    expect(matchesCited(12, 13)).toBe(false);
    expect(matchesCited("12", 12)).toBe(false);
    expect(matchesCited(true, "true")).toBe(false);
    expect(matchesCited({ a: 1 }, '{"a":1}')).toBe(false);
  });

  it("finds text written in cited text as whole words", () => {
    expect(matchesCited("Ann", "Ann")).toBe(true);
    expect(matchesCited("Ann", "Signed, Ann.")).toBe(true);
    expect(matchesCited("blue widgets", "three blue widgets")).toBe(true);
    expect(matchesCited("Ann", "Annual report")).toBe(false);
    expect(matchesCited("nual", "Annual report")).toBe(false);
    expect(matchesCited("Ann", "Joann")).toBe(false);
  });

  it("finds a number only where the number is written whole", () => {
    expect(matchesCited(3, "3 bolts")).toBe(true);
    expect(matchesCited(13, "13 bolts")).toBe(true);
    expect(matchesCited(3, "13 bolts")).toBe(false);
    expect(matchesCited("250", "Total 1,250")).toBe(false);
    expect(matchesCited("1,250", "Total 1,250.")).toBe(true);
    expect(matchesCited(250, "Total 250,000")).toBe(false);
    expect(matchesCited("50", "Paid 12.50")).toBe(false);
    expect(matchesCited("April 1", "by April 14.")).toBe(false);
    expect(matchesCited("April 14", "by April 14.")).toBe(true);
  });

  it("lets an end that isn't part of a word or number touch anything", () => {
    expect(matchesCited("$500.00", "a gift of $500.00.")).toBe(true);
    expect(matchesCited("$500.00", "US$500.00")).toBe(true);
    expect(matchesCited("$500.0", "US$500.00")).toBe(false);
    expect(matchesCited("12.", "12.50")).toBe(false);
  });

  it("normalizes nothing", () => {
    expect(matchesCited(12.5, "Unit price 12.50 each")).toBe(false);
    expect(matchesCited(12.5, "Unit price 12,5 each")).toBe(false);
    expect(matchesCited(1200, "Total 1,200")).toBe(false);
    expect(matchesCited("Blue widgets", "three blue widgets")).toBe(false);
    expect(matchesCited("three blue widgets", "three  blue\nwidgets")).toBe(false);
  });

  it("never finds empty text", () => {
    expect(matchesCited("", "anything")).toBe(false);
    expect(matchesCited("", "")).toBe(false);
    expect(containsWhole("", "")).toBe(false);
  });

  it("treats the needle as text, not a pattern", () => {
    expect(matchesCited("a.c", "abc")).toBe(false);
    expect(matchesCited("(1)", "item (1) only")).toBe(true);
    expect(matchesCited("C++", "C++ and Rust")).toBe(true);
  });

  it("reads letters beyond ASCII and outside the basic plane as word characters", () => {
    expect(matchesCited("José", "Josées")).toBe(false);
    expect(matchesCited("José", "for José, thanks")).toBe(true);
    expect(matchesCited("𝒜", "𝒜𝒜")).toBe(false);
  });
});

describe("resolvePath", () => {
  const content = { lines: [{ sku: "SKU-1", tags: ["a", "b"] }], total: 0, note: null };

  it("follows dotted paths through objects and arrays", () => {
    expect(resolvePath(content, "lines.0.sku")).toEqual({ found: true, value: "SKU-1" });
    expect(resolvePath(content, "lines.0.tags.1")).toEqual({ found: true, value: "b" });
    expect(resolvePath(content, "lines.0")).toEqual({ found: true, value: content.lines[0] });
    expect(resolvePath(content, "total")).toEqual({ found: true, value: 0 });
    expect(resolvePath(content, "note")).toEqual({ found: true, value: null });
  });

  it("finds nothing past the end, through primitives, or on inherited properties", () => {
    for (const path of [
      "lines.1",
      "lines.01",
      "lines.-1",
      "lines.length",
      "lines.0.sku.length",
      "constructor",
      "total.x",
      "missing",
    ]) {
      expect(resolvePath(content, path), path).toEqual({ found: false });
    }
    expect(resolvePath("some text", "0")).toEqual({ found: false });
  });
});
