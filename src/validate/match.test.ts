import { describe, expect, it } from "vitest";
import { collapseWhitespace, deepEqual, matchesCited } from "./match.ts";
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
  it("matches a value equal to the cited one", () => {
    expect(
      matchesCited({ city: "Springfield", zip: "00001" }, { zip: "00001", city: "Springfield" }),
    ).toBe(true);
    expect(matchesCited(12, 12)).toBe(true);
    expect(matchesCited(12, 13)).toBe(false);
  });

  it("matches text that appears verbatim in cited text after collapsing whitespace", () => {
    expect(matchesCited("three blue widgets", "Ordered:\n  three   blue\twidgets.")).toBe(true);
    expect(matchesCited("three  blue\nwidgets", "Ordered: three blue widgets.")).toBe(true);
    expect(matchesCited("three blue widgets", "Ordered: threeblue widgets.")).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(matchesCited("Blue widgets", "three blue widgets")).toBe(false);
  });

  it("writes a number with String() to find it in cited text", () => {
    expect(matchesCited(12.5, "Unit price 12.5 each")).toBe(true);
    expect(matchesCited(12.5, "Unit price 12,5 each")).toBe(false);
    expect(matchesCited(1200, "Total 1,200")).toBe(false);
  });

  it("matches a substring, so a number inside a longer one still counts as written", () => {
    // Verbatim means substring, as the rule is written; a field that needs whole-number
    // matching cites the number itself with `at` and gets deep equality instead.
    expect(matchesCited(12.5, "Unit price 12.50 each")).toBe(true);
  });

  it("never matches structured values against text", () => {
    expect(matchesCited(true, "true")).toBe(false);
    expect(matchesCited({ a: 1 }, '{"a":1}')).toBe(false);
  });

  it("collapses each whitespace run to one space without trimming", () => {
    expect(collapseWhitespace("  a \n\t b ")).toBe(" a b ");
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
