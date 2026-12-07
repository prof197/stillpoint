import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, list, lookup } from "../contract/index.ts";
import { agentViewHash, agentViewOf } from "./agent-view.ts";

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string() }),
  output: z.object({ total: z.number().int() }),
  run: () => ({ total: 300 }),
});

type Parts = Parameters<typeof defineContract>[0];

/** The order contract, with any part of its definition swapped for another. */
function order(change: Partial<Parts> = {}) {
  return defineContract({
    name: "toy_order",
    version: 1,
    source: "file:///toy/contract.ts",
    description: "An order's total.",
    input: z.object({ orderId: z.string() }),
    lookups: [getOrder],
    fields: {
      total: extracted(z.number().int().describe("The order's total, in cents.")),
      lines: list({ sku: extracted(z.string()), note: derived(z.string()) }),
    },
    checks: [
      {
        id: "total_positive",
        severity: "blocker",
        covers: ["total"],
        run: (v) => (Number(v.total) > 0 ? [] : [{ path: "total", message: "Not positive" }]),
      },
    ],
    ...change,
  } as Parts);
}

describe("the agent's view of a contract", () => {
  it("names the fields with their kinds, the offer's schema and each lookup", () => {
    const view = agentViewOf(order()) as Record<string, unknown>;
    expect(Object.keys(view)).toEqual([
      "name",
      "description",
      "input",
      "fields",
      "offer",
      "lookups",
    ]);
    expect(view.fields).toEqual([
      { name: "total", kind: "extracted" },
      {
        name: "lines",
        kind: "list",
        parts: [
          { name: "sku", kind: "extracted" },
          { name: "note", kind: "derived" },
        ],
      },
    ]);
    expect(JSON.stringify(view.offer)).toContain("The order's total, in cents.");
    expect(view.lookups).toMatchObject([{ name: "get_order", description: "One order by id." }]);
  });

  it("stays the same across a bump that changes only the version or the checks", () => {
    const before = agentViewHash(order());
    expect(agentViewHash(order({ version: 2 }))).toBe(before);
    expect(agentViewHash(order({ version: 3, checks: [] }))).toBe(before);
  });

  it("changes with a field, a field's description, a lookup or the input", () => {
    const before = agentViewHash(order());
    const changed = [
      order({ fields: { total: extracted(z.number().int().describe("The order's total.")) } }),
      order({
        fields: { total: derived(z.number().int().describe("The order's total, in cents.")) },
      }),
      order({ lookups: [] }),
      order({ input: z.object({ orderId: z.string(), rush: z.boolean() }) }),
      order({ description: "An order." }),
    ];
    for (const contract of changed) expect(agentViewHash(contract)).not.toBe(before);
  });

  it("shows dependencies only when declared, and changes with what they ask for", () => {
    expect(agentViewOf(order())).not.toHaveProperty("dependsOn");
    const input = z.object({ orderId: z.string(), quote: z.object({ total: z.number() }) });
    const dependent = (requirePriorSettlement: boolean) =>
      order({
        input,
        dependsOn: { quote: { contract: "toy_quote", fields: ["total"], requirePriorSettlement } },
      } as Partial<Parts>);
    expect(agentViewOf(dependent(false))).toMatchObject({
      dependsOn: [
        {
          key: "quote",
          contract: "toy_quote",
          fields: ["total"],
          many: false,
          requirePriorSettlement: false,
        },
      ],
    });
    const hashes = [order({ input }), dependent(false), dependent(true)].map(agentViewHash);
    expect(new Set(hashes).size).toBe(3);
  });
});
