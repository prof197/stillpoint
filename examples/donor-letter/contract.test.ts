import { readdirSync, readFileSync } from "node:fs";
import {
  BUILTIN_CHECK_IDS,
  createCheckContext,
  findingPaths,
  fixtureSchema,
  goldenOfferSchema,
  runFromFixture,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "./contract.ts";
import { gifts } from "./data.ts";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";

const here = new URL(".", import.meta.url);
const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, here), "utf8"));
const jsonFiles = (folder: string) =>
  readdirSync(new URL(folder, here))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));

describe("usd", () => {
  it.each([
    [50, "$0.50"],
    [24999, "$249.99"],
    [25000, "$250.00"],
    [100000, "$1,000.00"],
    [123456789, "$1,234,567.89"],
  ])("writes %i cents as %s", (cents, text) => {
    expect(usd(cents)).toBe(text);
  });
});

describe("synthetic gift ledger", () => {
  it("files each gift under its own id", () => {
    for (const [id, gift] of gifts) expect(gift.giftId).toBe(id);
  });

  it("refuses a gift id that doesn't exist", () => {
    expect(() => findGift.run({ giftId: "gift-999" })).toThrow(/gift-999/);
  });
});

describe("fixtures", () => {
  it.each(jsonFiles("fixtures"))("%s replays over the synthetic data", async (id) => {
    const run = await runFromFixture(
      contract,
      fixtureSchema.parse(readJson(`fixtures/${id}.json`)),
    );
    expect(run.sources.length).toBeGreaterThan(0);
  });
});

// Built-in findings come from validation, which lives outside the example; here the contract's
// own checks run on each golden offer they would see, in order and honoring any gate.
describe("golden offers", () => {
  const ids = jsonFiles("golden");

  it("number at least ten and reach every route", () => {
    const routes = ids.map(
      (id) => goldenOfferSchema.parse(readJson(`golden/${id}.json`)).expected.route,
    );
    expect(ids.length).toBeGreaterThanOrEqual(10);
    expect(new Set(routes)).toEqual(new Set(["settled", "blocked", "review"]));
  });

  it.each(ids)("%s gets its expected contract findings", async (id) => {
    const golden = goldenOfferSchema.parse(readJson(`golden/${id}.json`));
    const expected = golden.expected.findings
      .filter((finding) => !BUILTIN_CHECK_IDS.has(finding.checkId))
      .map(({ checkId, path, severity }) => ({ checkId, path, severity }));

    const parsed: Record<string, unknown> = {};
    let checksRun = Object.keys(golden.offer.values).every((key) =>
      Object.hasOwn(contract.fields, key),
    );
    for (const [name, field] of Object.entries(contract.fields)) {
      const result = field.schema.safeParse(golden.offer.values[name]);
      if (golden.offer.values[name] === undefined || !result.success) checksRun = false;
      else parsed[name] = result.data;
    }
    if (!checksRun) {
      expect(expected).toEqual([]);
      return;
    }

    const fixture = fixtureSchema.parse(readJson(`fixtures/${golden.fixture}.json`));
    const run = await runFromFixture(contract, fixture);
    const context = createCheckContext(contract, {
      ...run,
      input: contract.input.parse(run.input),
    });
    const actual = [];
    for (const check of contract.checks) {
      const findings = check.run(parsed as never, context);
      for (const finding of findings) {
        for (const path of findingPaths(finding.path)) {
          const field = path.split(".")[0] ?? "";
          expect(check.covers as readonly string[]).toContain(field);
        }
        actual.push({
          checkId: check.id,
          path: [...findingPaths(finding.path)],
          severity: check.severity,
        });
      }
      if (check.gate === true && findings.length > 0) break;
    }
    expect(actual).toEqual(expected);
  });
});
