import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { contractTools, serverTools, TOOL_NAME_LIMIT, toolName } from "./tools.ts";

const findOrder = lookup({
  name: "find_order",
  description: "One order by its id.",
  input: z.object({ orderId: z.string() }),
  output: z.object({ orderId: z.string(), total: z.number().int() }),
  run: ({ orderId }) => ({ orderId, total: 1200 }),
});

const toy = (name: string) =>
  defineContract({
    name,
    version: 1,
    source: import.meta.url,
    description: "A toy order summary.",
    input: z.object({ orderId: z.string() }),
    lookups: [findOrder],
    fields: { total: extracted(z.number().int()), summary: derived(z.string()) },
    checks: [],
  });

describe("contractTools", () => {
  const tools = contractTools(toy("toy_order"));

  it("names every tool after its contract", () => {
    expect(
      [tools.startRun, ...tools.lookups, tools.offer, tools.submit, tools.getRun].map(
        (t) => t.name,
      ),
    ).toEqual([
      "toy_order__start_run",
      "toy_order__find_order",
      "toy_order__offer",
      "toy_order__submit",
      "toy_order__get_run",
    ]);
  });

  it("parses each tool's arguments with the contract's own schemas", () => {
    expect(tools.startRun.input.safeParse({ input: { orderId: "order-001" } }).success).toBe(true);
    expect(tools.startRun.input.safeParse({ input: {} }).success).toBe(false);
    const [findOrderTool] = tools.lookups;
    expect(findOrderTool?.input.safeParse({ runId: "r", args: { orderId: 7 } }).success).toBe(
      false,
    );
    expect(tools.offer.input.parse({ runId: "r", values: { total: 1200 } })).toEqual({
      runId: "r",
      values: { total: 1200 },
      citations: {},
      supplied: [],
    });
    expect(tools.offer.input.safeParse({ runId: "r", values: { totl: 1 } }).success).toBe(false);
    expect(tools.submit.input.parse({ runId: "r" })).toEqual({ runId: "r", mode: "complete" });
  });

  it("types a lookup's result by the lookup's output schema", () => {
    const output = tools.lookups[0]?.output;
    expect(output?.safeParse({ sourceId: "s", result: { orderId: "o", total: 1 } }).success).toBe(
      true,
    );
    expect(output?.safeParse({ sourceId: "s", result: { total: "1" } }).success).toBe(false);
  });

  it("gives JSON Schema for every input and output", () => {
    for (const tool of serverTools([toy("toy_order")])) {
      expect(z.toJSONSchema(tool.input, { io: "input" }).type).toBe("object");
      expect(z.toJSONSchema(tool.output).type).toBe("object");
    }
  });
});

describe("toolName and serverTools", () => {
  it("refuses a name clients won't accept", () => {
    expect(toolName("a", "b")).toBe("a__b");
    expect(() => toolName("x".repeat(TOOL_NAME_LIMIT), "offer")).toThrow(/at most 64/);
    expect(() => toolName("a b", "offer")).toThrow();
  });

  it("hosts several contracts, but not two of one name", () => {
    expect(serverTools([toy("toy_a"), toy("toy_b")])).toHaveLength(10);
    expect(() => serverTools([toy("toy_a"), toy("toy_a")])).toThrow(/Two contracts/);
  });
});
