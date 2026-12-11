import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, lookup } from "../contract/index.ts";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { mountContractTools } from "./mount.ts";

// A contract written short serves over MCP like any other: each lookup is a tool named by its
// key, described by its name unless it says more, and a lookup taking a plain string takes it
// as the call's args.

const Proposal = z.object({ clientName: z.string(), totalCents: z.number().int() });
const invoice = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
  lookups: {
    proposal: lookup(z.string(), Proposal, (id) => ({
      clientName: `Client for ${id}`,
      totalCents: 1000,
    })),
  },
  fields: z.object({ clientName: z.string(), totalCents: z.number().int() }),
  extracted: ["clientName"],
  checks: ({ blocker }) => ({
    totalIsProposal: blocker(["totalCents"], ({ values, recorded }) =>
      recorded.proposal.some((p) => p.totalCents === values.totalCents)
        ? undefined
        : "Bill the proposal's total",
    ),
  }),
});

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

describe("a contract written short, over MCP", () => {
  it("serves its keyed lookups as tools and fills a run through them", async () => {
    const ledger = new MemoryLedger();
    const loop = createLoop({
      ledger,
      contracts: [invoice],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-001",
    });
    const server = new McpServer({ name: "test-server", version: "0.0.1" });
    mountContractTools(server, loop, [invoice]);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "scripted-client", version: "1.2.3" });
    await client.connect(clientSide);
    open.push(client, server);
    const call = async (name: string, args: Record<string, unknown>) =>
      (await client.callTool({ name, arguments: args })).structuredContent as Record<
        string,
        unknown
      >;

    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "toy_invoice__proposal")?.description).toMatch(
      /^proposal The result is recorded as a source/,
    );
    const { runId } = await call("toy_invoice__start_run", { input: "prop-001" });
    const { sourceId } = await call("toy_invoice__proposal", { runId, args: "prop-001" });
    expect(sourceId).toEqual(expect.any(String));
    const offered = await call("toy_invoice__offer", {
      runId,
      values: { clientName: "Client for prop-001", totalCents: 1000 },
      citations: {
        clientName: [{ source: sourceId, at: "clientName" }],
        totalCents: [{ source: sourceId }],
      },
    });
    expect(offered).toMatchObject({ findings: [] });
    expect(await call("toy_invoice__submit", { runId })).toMatchObject({ result: "review" });
  });
});
