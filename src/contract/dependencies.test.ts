import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { type Dependency, defineContract, dependenciesOf, derived } from "./index.ts";

const balances = z.record(z.string(), z.number().int());

const settleUp = {
  name: "settle_up",
  version: 1,
  source: import.meta.url,
  description: "Net balances across several trips.",
  input: z.object({ group: z.string(), trips: z.array(z.object({ balances })) }),
  dependsOn: { trips: { contract: "expense_split", fields: ["balances"], many: true } },
  fields: { net: derived(balances) },
  checks: [],
} as const;

// Runtime validation exists for JavaScript callers, so these go around the types.
const defineLoosely = (overrides: Record<string, unknown>) =>
  defineContract({ ...settleUp, ...overrides } as unknown as Parameters<typeof defineContract>[0]);

describe("dependsOn", () => {
  it("is kept on the contract, and resolves with its defaults in the order declared", () => {
    const contract = defineContract({
      ...settleUp,
      input: z.object({
        trips: z.array(z.object({ balances })),
        rules: z.object({ net: balances }),
      }),
      dependsOn: {
        trips: { contract: "expense_split", fields: ["balances"], many: true },
        rules: { contract: "settle_up", fields: ["net"], requirePriorSettlement: true },
      },
    });
    expect(dependenciesOf(contract)).toEqual([
      {
        key: "trips",
        contract: "expense_split",
        fields: ["balances"],
        many: true,
        requirePriorSettlement: false,
      },
      {
        key: "rules",
        contract: "settle_up",
        fields: ["net"],
        many: false,
        requirePriorSettlement: true,
      },
    ]);
  });

  it("resolves to none when a contract declares none", () => {
    const { dependsOn: _, ...alone } = settleUp;
    expect(dependenciesOf(defineContract(alone))).toEqual([]);
  });

  it.each([
    [
      "a key its input doesn't have",
      { dependsOn: { legs: settleUp.dependsOn.trips } },
      /fills no key/,
    ],
    [
      "an input that isn't an object",
      { input: z.array(z.string()), dependsOn: settleUp.dependsOn },
      /input must be an object/,
    ],
    [
      "no contract named",
      { dependsOn: { trips: { fields: ["balances"] } } },
      /must name a contract/,
    ],
    [
      "a contract name that isn't snake case",
      { dependsOn: { trips: { contract: "ExpenseSplit", fields: ["balances"] } } },
      /must name a contract/,
    ],
    [
      "no field read",
      { dependsOn: { trips: { contract: "expense_split", fields: [] } } },
      /reads no field/,
    ],
    [
      "a field name that isn't one",
      { dependsOn: { trips: { contract: "expense_split", fields: ["balances.alice"] } } },
      /isn't a field name/,
    ],
    [
      "a field read twice",
      { dependsOn: { trips: { contract: "expense_split", fields: ["balances", "balances"] } } },
      /reads "balances" twice/,
    ],
    [
      "a flag that isn't a boolean",
      {
        dependsOn: {
          trips: { contract: "expense_split", fields: ["balances"], requirePriorSettlement: "yes" },
        },
      },
      /set requirePriorSettlement to true or false/,
    ],
  ])("refuses %s", (_, overrides, message) => {
    expect(() => defineLoosely(overrides)).toThrow(message);
  });

  it("types its keys against the input", () => {
    expectTypeOf(settleUp.dependsOn.trips).toExtend<Dependency>();
    // Never called: the type error is the test, and at runtime the key would be refused.
    const _misnamed = () =>
      defineContract({
        ...settleUp,
        dependsOn: {
          // @ts-expect-error: "legs" isn't a key of the input
          legs: { contract: "expense_split", fields: ["balances"] },
        },
      });
  });
});
