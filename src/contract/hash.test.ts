import { describe, expect, it } from "vitest";
import { canonicalJson, hashJson } from "./hash.ts";

describe("canonicalJson and hashJson", () => {
  it("ignore key order and undefined members", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: undefined }] })).toBe('{"a":[{"d":2}],"b":1}');
    expect(hashJson({ b: 1, a: 2 })).toBe(hashJson({ a: 2, b: 1, c: undefined }));
  });

  it("tell different data apart", () => {
    expect(hashJson({ a: 1 })).not.toBe(hashJson({ a: "1" }));
    expect(hashJson([1, 2])).not.toBe(hashJson([2, 1]));
    expect(hashJson({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
