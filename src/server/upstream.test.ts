import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { partOffer, TOY_CHAIN, totalOffer } from "../loop/toy-chain.ts";
import { mountContractTools } from "./mount.ts";
import { contractTools } from "./tools.ts";

const [part, total, notice] = TOY_CHAIN;

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connect() {
  let runs = 0;
  let ticks = 0;
  const ledger = new MemoryLedger();
  const loop = createLoop({
    ledger,
    contracts: [...TOY_CHAIN],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  const server = new McpServer({ name: "test-server", version: "0.0.1" });
  mountContractTools(server, loop, [...TOY_CHAIN]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "scripted-client", version: "1.2.3" });
  await client.connect(clientSide);
  open.push(client, server);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError === true) {
      const [content] = z.array(z.object({ text: z.string() })).parse(result.content);
      return { error: content?.text ?? "" };
    }
    return result.structuredContent as Record<string, unknown>;
  };
  return { call, ledger };
}

const inputSchemaOf = (contract: (typeof TOY_CHAIN)[number]) =>
  z.toJSONSchema(contractTools(contract).startRun.input, { io: "input" });

describe("start_run for a contract with dependencies", () => {
  it("leaves a contract without dependencies its tool as it was", () => {
    expect(inputSchemaOf(part)).toEqual(
      z.toJSONSchema(z.strictObject({ input: part.input.describe("The run's input.") }), {
        io: "input",
      }),
    );
  });

  it("takes the upstream runs by dependency, and an input without the keys they fill", () => {
    expect(inputSchemaOf(total)).toMatchObject({
      required: ["upstream"],
      properties: {
        input: { properties: { label: { type: "string" } } },
        upstream: {
          required: ["parts"],
          properties: { parts: { type: "array", minItems: 1, items: { type: "string" } } },
        },
      },
    });
    const schema = inputSchemaOf(total) as unknown as {
      properties: { input: { properties: object } };
    };
    expect(Object.keys(schema.properties.input.properties)).toEqual(["label"]);
    expect(inputSchemaOf(notice)).toMatchObject({
      properties: { upstream: { properties: { summed: { type: "string" } } } },
    });
    expect(contractTools(notice).startRun.input.shape.upstream.description).toBeDefined();
  });

  it("starts a run from its upstream runs over MCP and fills its input from them", async () => {
    const { call, ledger } = await connect();
    const ids: string[] = [];
    for (const partId of ["part-001", "part-002"]) {
      const { runId } = (await call("toy_part__start_run", { input: { partId } })) as {
        runId: string;
      };
      await call("toy_part__get_part", { runId, args: { partId } });
      await call("toy_part__offer", { runId, ...partOffer(partId === "part-001" ? 300 : 400) });
      await call("toy_part__submit", { runId });
      ids.push(runId);
    }
    const started = await call("toy_total__start_run", { upstream: { parts: ids } });
    expect(started).toMatchObject({
      upstream: [
        {
          dependency: "parts",
          runId: ids[0],
          sourceId: "upstream-parts-1",
          values: { amount: 300 },
        },
        {
          dependency: "parts",
          runId: ids[1],
          sourceId: "upstream-parts-2",
          values: { amount: 400 },
        },
      ],
    });
    const runId = String(started.runId);
    const [start] = await ledger.events(runId);
    expect(start).toMatchObject({ input: { parts: [{ amount: 300 }, { amount: 400 }] } });
    expect(await call("toy_total__offer", { runId, ...totalOffer(700, 2) })).toMatchObject({
      findings: [],
    });
    expect(await call("toy_total__get_run", { runId })).toMatchObject({
      input: { parts: [{ amount: 300 }, { amount: 400 }] },
      upstream: [{ runId: ids[0] }, { runId: ids[1] }],
    });
    // An input beside the upstream runs keeps its own keys.
    expect(
      await call("toy_total__start_run", { input: { label: "q1" }, upstream: { parts: ids } }),
    ).toMatchObject({ runId: "run-004" });
  });

  it("refuses upstream runs the loop refuses, with the loop's code", async () => {
    const { call } = await connect();
    const { runId } = (await call("toy_part__start_run", {
      input: { partId: "part-001" },
    })) as { runId: string };
    expect(await call("toy_total__start_run", { upstream: { parts: [runId] } })).toEqual({
      error: expect.stringMatching(/^upstream_waiting: /),
    });
    expect(await call("toy_total__start_run", {})).toEqual({
      error: expect.stringMatching(/^invalid_upstream: Name the toy_part runs/),
    });
    expect(await call("toy_total__start_run", { upstream: { parts: ["run-404"] } })).toEqual({
      error: expect.stringMatching(/^invalid_upstream: /),
    });
    expect(
      await call("toy_total__start_run", {
        input: { parts: [{ amount: 1 }] },
        upstream: { parts: [runId] },
      }),
    ).toEqual({ error: expect.stringMatching(/^invalid_input: Leave "parts" out/) });
    // Only a contract with dependencies takes upstream runs.
    expect(
      await call("toy_part__start_run", { input: { partId: "part-001" }, upstream: {} }),
    ).toEqual({ error: expect.stringMatching(/^invalid_call: /) });
  });
});
