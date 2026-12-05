import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  createCheckContext,
  defineContract,
  derived,
  extracted,
  isContract,
  lookup,
} from "./index.ts";

const findThing = lookup({
  name: "find_thing",
  description: "One thing by id.",
  input: z.object({ id: z.string() }),
  output: z.object({ label: z.string(), count: z.number() }),
  run: ({ id }) => ({ label: `thing ${id}`, count: 2 }),
});

const base = {
  name: "toy",
  version: 1,
  source: import.meta.url,
  description: "Two fields and one check.",
  input: z.object({ id: z.string() }),
  lookups: [findThing],
  fields: { label: extracted(z.string()), summary: derived(z.string()) },
  checks: [
    {
      id: "summary_names_label",
      severity: "blocker",
      covers: ["label", "summary"],
      run: (v: { label: string; summary: string }) =>
        v.summary.includes(v.label) ? [] : [{ path: "summary", message: "Name the label" }],
    },
  ],
} as const;

// Runtime validation exists for JavaScript callers, so these tests go around the types.
const defineLoosely = (overrides: Record<string, unknown>) =>
  defineContract({ ...base, ...overrides } as unknown as Parameters<typeof defineContract>[0]);

describe("defineContract", () => {
  it("accepts a well-formed contract and freezes it", () => {
    const contract = defineContract(base);
    expect(contract.name).toBe("toy");
    expect(contract.lookups).toEqual([findThing]);
    expect(Object.isFrozen(contract)).toBe(true);
  });

  it("defaults lookups to none", () => {
    const { lookups: _, ...withoutLookups } = base;
    expect(defineContract(withoutLookups).lookups).toEqual([]);
  });

  it.each([
    ["a duplicate check id", { checks: [base.checks[0], base.checks[0]] }, /used twice/],
    [
      "covers naming an unknown field",
      { checks: [{ ...base.checks[0], covers: ["labl"] }] },
      /"labl", which is not a field/,
    ],
    [
      "gate on a flag",
      { checks: [{ ...base.checks[0], severity: "flag", gate: true }] },
      /only a blocker can gate/,
    ],
    [
      "gate: false on an info check",
      { checks: [{ ...base.checks[0], severity: "info", gate: false }] },
      /only a blocker can gate/,
    ],
    [
      "a built-in check id",
      { checks: [{ ...base.checks[0], id: "extracted_matches_source" }] },
      /reserved for a built-in/,
    ],
    ["an empty covers list", { checks: [{ ...base.checks[0], covers: [] }] }, /covers no field/],
    [
      "an unknown severity",
      { checks: [{ ...base.checks[0], severity: "warn" }] },
      /unknown severity/,
    ],
    ["a name that isn't snake case", { name: "Toy-Contract" }, /lower snake case/],
    ["a version of zero", { version: 0 }, /positive integer/],
    [
      "a field name with a dot",
      { fields: { "a.b": derived(z.string()) }, checks: [] },
      /identifier/,
    ],
    ["a lookup declared twice", { lookups: [findThing, findThing] }, /declared twice/],
  ])("rejects %s", (_name, overrides, message) => {
    expect(() => defineLoosely(overrides)).toThrow(message);
  });
});

describe("source and isContract", () => {
  it("requires the defining module's URL", () => {
    expect(() => defineLoosely({ source: undefined })).toThrow(/import\.meta\.url/);
    expect(() => defineLoosely({ source: "contract.ts" })).toThrow(/import\.meta\.url/);
    expect(defineLoosely({}).source).toBe(import.meta.url);
  });

  it("recognizes a contract made by defineContract, and nothing else", () => {
    expect(isContract(defineLoosely({}))).toBe(true);
    expect(isContract({ ...defineLoosely({}) })).toBe(false);
    expect(isContract(base)).toBe(false);
    expect(isContract(null)).toBe(false);
  });

  it("carries no fingerprint: the check command computes it from the source", () => {
    expect(Object.keys(defineLoosely({}))).not.toContain("fingerprint");
  });
});

describe("createCheckContext", () => {
  const contract: AnyContract = defineContract(base);
  const run = {
    input: { id: "t1" },
    startedAt: "2026-03-01T09:00:00Z",
    sources: [
      {
        id: "s1",
        kind: "lookup",
        lookup: "find_thing",
        args: { id: "t1" },
        content: { label: "a", count: 1 },
      },
      { id: "s2", kind: "supplied", content: "free text" },
      {
        id: "s3",
        kind: "lookup",
        lookup: "find_thing",
        args: { id: "t2" },
        content: { label: "b", count: 2 },
      },
    ],
  } as const;

  it("serves the run's input, start time and sources", () => {
    const context = createCheckContext(contract, run);
    expect(context.input).toEqual({ id: "t1" });
    expect(context.startedAt).toBe("2026-03-01T09:00:00Z");
    expect(context.sources).toHaveLength(3);
  });

  it("returns one lookup's recorded calls, oldest first", () => {
    expect(createCheckContext(contract, run).recorded("find_thing")).toEqual([
      { source: "s1", args: { id: "t1" }, result: { label: "a", count: 1 } },
      { source: "s3", args: { id: "t2" }, result: { label: "b", count: 2 } },
    ]);
  });

  it("refuses a lookup the contract doesn't serve", () => {
    expect(() => createCheckContext(contract, run).recorded("find_other")).toThrow(
      /no lookup named "find_other"/,
    );
  });

  it("refuses a recorded result its lookup's schema rejects", () => {
    const bad = {
      ...run,
      sources: [
        { id: "s1", kind: "lookup", lookup: "find_thing", args: { id: "t1" }, content: {} },
      ],
    } as const;
    expect(() => createCheckContext(contract, bad).recorded("find_thing")).toThrow();
  });
});
