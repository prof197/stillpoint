import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineContract,
  derived,
  fixtureSchema,
  goldenOfferSchema,
  lookup,
  runFromFixture,
} from "./index.ts";

const findThing = lookup({
  name: "find_thing",
  description: "One thing by id.",
  input: z.object({ id: z.string() }),
  output: z.object({ label: z.string() }),
  run: async ({ id }) => ({ label: `thing ${id}` }),
});

const contract = defineContract({
  name: "toy",
  version: 1,
  source: import.meta.url,
  description: "One field.",
  input: z.object({ id: z.string() }),
  lookups: [findThing],
  fields: { summary: derived(z.string()) },
  checks: [],
});

const fixture = fixtureSchema.parse({
  description: "One lookup and one supplied note.",
  input: { id: "t1" },
  startedAt: "2026-03-01T09:00:00Z",
  lookups: [{ source: "s1", lookup: "find_thing", args: { id: "t1" } }],
  supplied: [{ source: "s2", content: "a note" }],
});

describe("runFromFixture", () => {
  it("replays each lookup call and records it under the fixture's source id", async () => {
    expect(await runFromFixture(contract, fixture)).toEqual({
      input: { id: "t1" },
      startedAt: "2026-03-01T09:00:00Z",
      sources: [
        {
          id: "s1",
          kind: "lookup",
          lookup: "find_thing",
          args: { id: "t1" },
          content: { label: "thing t1" },
        },
        { id: "s2", kind: "supplied", content: "a note" },
      ],
    });
  });

  it("refuses an input the contract rejects", async () => {
    await expect(runFromFixture(contract, { ...fixture, input: { id: 1 } })).rejects.toThrow();
  });

  it("refuses a lookup the contract doesn't serve", async () => {
    const calls = [{ source: "s1", lookup: "find_other", args: {} }];
    await expect(runFromFixture(contract, { ...fixture, lookups: calls })).rejects.toThrow(
      /no lookup named "find_other"/,
    );
  });

  it("refuses a source id used twice", async () => {
    const supplied = [{ source: "s1", content: "clash" }];
    await expect(runFromFixture(contract, { ...fixture, supplied })).rejects.toThrow(/used twice/);
    const upstream = [{ source: "s2", dependency: "thing", runId: "run-001", content: {} }];
    await expect(runFromFixture(contract, { ...fixture, upstream })).rejects.toThrow(/used twice/);
  });

  it("records each upstream source with its dependency, run and values", async () => {
    const upstream = [
      { source: "u1", dependency: "thing", runId: "run-001", content: { label: "thing t0" } },
    ];
    const { sources } = await runFromFixture(contract, { ...fixture, upstream });
    expect(sources.at(-1)).toEqual({
      id: "u1",
      kind: "upstream",
      dependency: "thing",
      runId: "run-001",
      content: { label: "thing t0" },
    });
  });
});

describe("fixtureSchema", () => {
  it("requires a start time with an offset", () => {
    expect(() => fixtureSchema.parse({ ...fixture, startedAt: "2026-03-01" })).toThrow();
  });

  it("defaults supplied and upstream sources to none", () => {
    const { supplied: _, ...rest } = fixture;
    expect(fixtureSchema.parse(rest).supplied).toEqual([]);
    expect(fixtureSchema.parse(rest).upstream).toEqual([]);
  });
});

describe("goldenOfferSchema", () => {
  const golden = {
    description: "A summary that cites the lookup.",
    fixture: "one-thing",
    offer: { values: { summary: "thing t1" }, citations: { summary: [{ source: "s1" }] } },
    expected: { outcome: "valid", route: "settled", findings: [] },
  };

  it("defaults the submit to complete and missing fields to none", () => {
    const parsed = goldenOfferSchema.parse(golden);
    expect(parsed.submit).toBe("complete");
    expect(parsed.expected.missing).toEqual([]);
  });

  it("requires each expected finding's check id, path and severity", () => {
    const finding = { checkId: "derived_has_citation", path: ["summary"], severity: "flag" };
    const withFinding = {
      ...golden,
      expected: { ...golden.expected, route: "review", findings: [finding] },
    };
    expect(goldenOfferSchema.parse(withFinding).expected.findings).toEqual([finding]);
    const noPath = {
      ...withFinding,
      expected: { ...withFinding.expected, findings: [{ ...finding, path: [] }] },
    };
    expect(() => goldenOfferSchema.parse(noPath)).toThrow();
  });

  it("refuses unknown keys, so a misspelled expectation can't pass silently", () => {
    expect(() => goldenOfferSchema.parse({ ...golden, expect: {} })).toThrow();
  });

  it("refuses a route M2 doesn't have", () => {
    const route = { ...golden, expected: { ...golden.expected, route: "exhausted" } };
    expect(() => goldenOfferSchema.parse(route)).toThrow();
  });
});
