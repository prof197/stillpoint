import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { canonicalJson, hashJson } from "../contract/index.ts";
import {
  defineFulfiller,
  type FulfillerConfig,
  type FulfillerDefinition,
  isFulfiller,
} from "./index.ts";

const base = {
  name: "notes_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "model-a", prompt: "Draft the note.", tools: ["find_item"] },
  fulfill: () => ({ values: {} }),
} satisfies FulfillerDefinition;

// Runtime validation exists for JavaScript callers, so these tests go around the types.
const defineLoosely = (overrides: Record<string, unknown>) =>
  defineFulfiller({ ...base, ...overrides } as unknown as FulfillerDefinition);

describe("defineFulfiller", () => {
  it("accepts a well-formed fulfiller and freezes it", () => {
    const fulfiller = defineFulfiller(base);
    expect(fulfiller.name).toBe("notes_drafter");
    expect(fulfiller.source).toBe(import.meta.url);
    expect(Object.isFrozen(fulfiller)).toBe(true);
    expect(Object.isFrozen(fulfiller.identity)).toBe(true);
  });

  it.each([
    ["a name with spaces", { name: "notes drafter" }, /lower snake case/],
    ["a name with a population key's separators", { name: "notes@2#x" }, /lower snake case/],
    ["an upper case name", { name: "NotesDrafter" }, /lower snake case/],
    ["a missing name", { name: undefined }, /lower snake case/],
    ["a version of zero", { version: 0 }, /positive integer/],
    ["a fractional version", { version: 1.5 }, /positive integer/],
    ["a version as text", { version: "1" }, /positive integer/],
    ["a missing source", { source: undefined }, /import\.meta\.url/],
    ["a source that isn't a URL", { source: "fulfiller.ts" }, /import\.meta\.url/],
    ["a fulfill that isn't a function", { fulfill: "draft" }, /function/],
    ["a config that isn't JSON", { config: { at: new Date(0) } }, /JSON/],
    ["a config holding a function", { config: { run: () => 1 } }, /JSON/],
  ])("rejects %s", (_, overrides, message) => {
    expect(() => defineLoosely(overrides)).toThrow(message);
  });

  it("keeps a frozen copy of the config, so the hash can't go stale", () => {
    const config = { model: "model-a", tools: ["find_item"] };
    const fulfiller = defineFulfiller({ ...base, config });
    config.tools.push("other");
    expect(fulfiller.config).toEqual({ model: "model-a", tools: ["find_item"] });
    expect(Object.isFrozen(fulfiller.config)).toBe(true);
    expect(Object.isFrozen((fulfiller.config as { tools: string[] }).tools)).toBe(true);
    expect(fulfiller.configHash).toBe(
      hashJson({ name: base.name, version: 1, config: { model: "model-a", tools: ["find_item"] } }),
    );
  });
});

describe("the identity", () => {
  it("is the name, the version and the hash of both with the config, and no code", () => {
    const fulfiller = defineFulfiller(base);
    expect(fulfiller.identity).toEqual({
      name: "notes_drafter",
      version: 1,
      configHash: hashJson({ name: base.name, version: base.version, config: base.config }),
    });
    expect(fulfiller.configHash).toBe(fulfiller.identity.configHash);
  });

  it("stays the same across releases", () => {
    // Pinned: a changed hash starts a new population for every run already recorded.
    expect(defineFulfiller(base).configHash).toBe(
      "ad205783672a637e809bdef841b26e9d72cd92a76596db1ed0773e750e2ab64b",
    );
  });

  it("ignores key order, the source and the function", () => {
    const reordered = defineFulfiller({
      ...base,
      source: "file:///elsewhere/fulfiller.ts",
      config: { tools: ["find_item"], prompt: "Draft the note.", model: "model-a" },
      fulfill: () => ({ values: { note: "other code, same version" } }),
    });
    expect(reordered.identity).toEqual(defineFulfiller(base).identity);
  });

  it.each([
    ["the name", { name: "notes_drafter_b" }],
    ["the version", { version: 2 }],
    ["the config", { config: { ...base.config, model: "model-b" } }],
  ])("changes with %s", (_, overrides) => {
    expect(defineFulfiller({ ...base, ...overrides }).configHash).not.toBe(
      defineFulfiller(base).configHash,
    );
  });

  it("is equal exactly when the configs are the same JSON", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
        const hashA = defineFulfiller({ ...base, config: a as FulfillerConfig }).configHash;
        const hashB = defineFulfiller({ ...base, config: b as FulfillerConfig }).configHash;
        expect(hashA === hashB).toBe(canonicalJson(a) === canonicalJson(b));
      }),
    );
  });
});

describe("isFulfiller", () => {
  it("recognizes a fulfiller made by defineFulfiller", () => {
    expect(isFulfiller(defineFulfiller(base))).toBe(true);
  });

  it("brands with the registered symbol, out of sight of keys and JSON", () => {
    const fulfiller = defineFulfiller(base);
    expect(Object.getOwnPropertySymbols(fulfiller)).toEqual([Symbol.for("stillpoint.fulfiller")]);
    expect(Object.keys(fulfiller)).not.toContain(Symbol.for("stillpoint.fulfiller"));
    expect(Object.getOwnPropertyDescriptor(fulfiller, Symbol.for("stillpoint.fulfiller"))).toEqual({
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  });

  it("recognizes nothing else, not even a copy", () => {
    const fulfiller = defineFulfiller(base);
    expect(isFulfiller({ ...fulfiller })).toBe(false);
    expect(isFulfiller(Object.assign({}, fulfiller))).toBe(false);
    expect(isFulfiller(Object.create(fulfiller))).toBe(false);
    expect(isFulfiller(JSON.parse(JSON.stringify(fulfiller)))).toBe(false);
    expect(isFulfiller(base)).toBe(false);
    expect(isFulfiller({ [Symbol("stillpoint.fulfiller")]: true })).toBe(false);
    expect(isFulfiller(null)).toBe(false);
    expect(isFulfiller("notes_drafter")).toBe(false);
  });

  it("is not a contract's brand", () => {
    expect(Object.getOwnPropertySymbols(defineFulfiller(base))).not.toContain(
      Symbol.for("stillpoint.contract"),
    );
  });
});
