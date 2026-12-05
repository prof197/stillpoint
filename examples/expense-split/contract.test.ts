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
import { trips } from "./data.ts";
import { getExpenses } from "./lookups.ts";
import { expectedBalances, shares, sumOf, unsettled } from "./split.ts";

const here = new URL(".", import.meta.url);
const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, here), "utf8"));
const jsonFiles = (folder: string) =>
  readdirSync(new URL(folder, here))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));

describe("shares", () => {
  it("splits an even receipt equally", () => {
    expect(Object.fromEntries(shares(9000, ["alpha", "charlie"]))).toEqual({
      alpha: 4500,
      charlie: 4500,
    });
  });

  it("gives the cents left over to the first sharers by id, whatever the listed order", () => {
    expect(Object.fromEntries(shares(10000, ["charlie", "alpha", "bravo"]))).toEqual({
      alpha: 3334,
      bravo: 3333,
      charlie: 3333,
    });
    expect(Object.fromEntries(shares(5, ["delta", "charlie", "bravo", "alpha"]))).toEqual({
      alpha: 2,
      bravo: 1,
      charlie: 1,
      delta: 1,
    });
  });

  it("always adds up to the receipt", () => {
    for (let cents = 1; cents <= 200; cents++) {
      for (const people of [
        ["a"],
        ["a", "b"],
        ["a", "b", "c"],
        ["a", "b", "c", "d", "e", "f", "g"],
      ]) {
        const total = [...shares(cents, people).values()].reduce((sum, share) => sum + share, 0);
        expect(total).toBe(cents);
      }
    }
  });
});

describe("expectedBalances", () => {
  it("is what each person paid minus their share", () => {
    const trip = trips.get("trip-002");
    expect(trip && expectedBalances(trip)).toEqual({
      alpha: 1641,
      bravo: -4692,
      charlie: -3091,
      delta: 6142,
    });
  });

  it("lists everyone on the trip, and sums to zero on every trip", () => {
    for (const trip of trips.values()) {
      const balances = expectedBalances(trip);
      expect(Object.keys(balances)).toEqual(trip.people);
      expect(sumOf(balances)).toBe(0);
    }
  });
});

describe("unsettled", () => {
  const balances = { alpha: 31500, bravo: -12000, charlie: -19500 };

  it("is empty when the transfers settle everyone", () => {
    const transfers = [
      { from: "bravo", to: "alpha", cents: 12000 },
      { from: "charlie", to: "alpha", cents: 19500 },
    ];
    expect(unsettled(balances, transfers)).toEqual([]);
  });

  it("names everyone a short transfer leaves owed or owing", () => {
    const transfers = [
      { from: "bravo", to: "alpha", cents: 12000 },
      { from: "charlie", to: "alpha", cents: 19000 },
    ];
    expect(unsettled(balances, transfers)).toEqual([
      { person: "alpha", cents: 500 },
      { person: "charlie", cents: -500 },
    ]);
  });

  it("counts someone with no balance as starting from zero", () => {
    expect(unsettled({ alpha: 0 }, [{ from: "alpha", to: "echo", cents: 100 }])).toEqual([
      { person: "alpha", cents: 100 },
      { person: "echo", cents: -100 },
    ]);
  });
});

describe("synthetic trips", () => {
  it("only name people on the trip, and no one twice on a receipt", () => {
    for (const trip of trips.values()) {
      for (const receipt of trip.receipts) {
        expect(trip.people).toContain(receipt.payer);
        for (const person of receipt.sharedBy) expect(trip.people).toContain(person);
        expect(new Set(receipt.sharedBy).size).toBe(receipt.sharedBy.length);
      }
    }
  });

  it("refuse a trip id that doesn't exist", () => {
    expect(() => getExpenses.run({ tripId: "trip-999" })).toThrow(/trip-999/);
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
// own checks run on each golden offer they would see, in order and honoring the gate.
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
