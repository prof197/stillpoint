import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Implementation, JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import {
  type LookupCallResult,
  type OfferResult,
  type RunApi,
  RunError,
  type RunView,
  type StartedRun,
  type SubmitResult,
} from "../loop/index.ts";
import { type MountOptions, mountContractTools } from "./mount.ts";
import { serverTools } from "./tools.ts";

const findOrder = lookup({
  name: "find_order",
  description: "One order by its id.",
  input: z.object({ orderId: z.string() }),
  output: z.object({ orderId: z.string(), total: z.number().int() }),
  run: ({ orderId }) => ({ orderId, total: 1200 }),
});

const findCustomer = lookup({
  name: "find_customer",
  description: "One customer by their id.",
  input: z.object({ customerId: z.string() }),
  output: z.object({ customerId: z.string(), name: z.string() }),
  run: ({ customerId }) => ({ customerId, name: "Test Customer" }),
});

const orderSummary = defineContract({
  name: "order_summary",
  version: 1,
  source: import.meta.url,
  description: "A toy order summary.",
  input: z.object({ orderId: z.string() }),
  lookups: [findOrder, findCustomer],
  fields: { total: extracted(z.number().int()), summary: derived(z.string()) },
  checks: [],
});

const noteTitle = defineContract({
  name: "note_title",
  version: 2,
  source: import.meta.url,
  description: "A toy title for a note.",
  input: z.object({ note: z.string() }),
  lookups: [],
  fields: { title: extracted(z.string()) },
  checks: [],
});

const contracts = [orderSummary, noteTitle];

const started: StartedRun = {
  runId: "run-001",
  contract: { name: "order_summary", version: 1 },
  fields: [
    { name: "total", kind: "extracted" },
    { name: "summary", kind: "derived" },
  ],
  checks: [],
  unchecked: ["total", "summary"],
  judged: [],
  blockedSubmitLimit: 3,
};
const looked: LookupCallResult = {
  sourceId: "src-001",
  result: { orderId: "order-001", total: 1200 },
};
const offered: OfferResult = {
  offerSeq: 1,
  outcome: "incomplete",
  complete: false,
  findings: [],
  missing: ["summary"],
};
const submitted: SubmitResult = {
  result: "review",
  reasons: [],
  blockedSubmits: 0,
  blockedSubmitLimit: 3,
};
const viewed: RunView = {
  runId: "run-001",
  contract: { name: "order_summary", version: 1 },
  population: "order_summary@1",
  status: "review",
  reasons: [],
};

type Call = readonly [method: keyof RunApi, ...args: unknown[]];

/**
 * A RunApi that records each call and answers with canned results, or with `fail`'s error.
 * Every run fills order_summary, unless its id starts with `note-`.
 */
function fakeApi(fail?: Partial<Record<keyof RunApi, unknown>>) {
  const calls: Call[] = [];
  const answer = async <T>(method: keyof RunApi, args: unknown[], result: T): Promise<T> => {
    calls.push([method, ...args]);
    if (fail?.[method] !== undefined) throw fail[method];
    return result;
  };
  const api: RunApi = {
    startRun: (...args) => answer("startRun", args, started),
    lookup: (...args) => answer("lookup", args, looked),
    offer: (...args) => answer("offer", args, offered),
    submit: (...args) => answer("submit", args, submitted),
    getRun: (...args) =>
      answer("getRun", args, {
        ...viewed,
        contract: {
          ...viewed.contract,
          name: args[0].startsWith("note-") ? "note_title" : "order_summary",
        },
      }),
  };
  return { api, calls };
}

/** The calls that did the work, without the reads that check a run's contract. */
function work(calls: readonly Call[]): Call[] {
  return calls.filter(([method]) => method !== "getRun");
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

async function connect(
  api: RunApi,
  options: MountOptions = {},
  clientInfo: Implementation = { name: "scripted-client", version: "1.2.3" },
) {
  const server = new McpServer({ name: "test-server", version: "0.0.1" });
  mountContractTools(server, api, contracts, options);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client(clientInfo);
  await client.connect(clientSide);
  open.push(client, server);
  return client;
}

/** The one text content a tool result carries. */
function textOf(result: Readonly<Record<string, unknown>>): string {
  const [only] = z
    .tuple([z.object({ type: z.literal("text"), text: z.string() })])
    .parse(result.content);
  return only.text;
}

describe("mountContractTools", () => {
  it("lists every tool of two contracts hosted on one server", async () => {
    const client = await connect(fakeApi().api);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "order_summary__start_run",
      "order_summary__find_order",
      "order_summary__find_customer",
      "order_summary__offer",
      "order_summary__submit",
      "order_summary__get_run",
      "note_title__start_run",
      "note_title__offer",
      "note_title__submit",
      "note_title__get_run",
    ]);
  });

  it("lists the names, descriptions and JSON Schemas contractTools gives", async () => {
    const client = await connect(fakeApi().api);
    const { tools } = await client.listTools();
    // The SDK renders Zod 4 schemas as draft-07, inputs as they're sent and outputs as returned.
    const expected = serverTools(contracts).map((spec) =>
      JSON.parse(
        JSON.stringify({
          name: spec.name,
          description: spec.description,
          inputSchema: z.toJSONSchema(spec.input, { io: "input", target: "draft-7" }),
          outputSchema: z.toJSONSchema(spec.output, { io: "output", target: "draft-7" }),
        }),
      ),
    );
    expect(
      tools.map(({ name, description, inputSchema, outputSchema }) => ({
        name,
        description,
        inputSchema,
        outputSchema,
      })),
    ).toEqual(expected);
  });

  it("calls every kind of tool and returns its structured result, also as text", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const cases = [
      ["order_summary__start_run", { input: { orderId: "order-001" } }, started],
      ["order_summary__find_order", { runId: "run-001", args: { orderId: "order-001" } }, looked],
      ["order_summary__offer", { runId: "run-001", values: { total: 1200 } }, offered],
      ["order_summary__submit", { runId: "run-001", mode: "as_is" }, submitted],
      ["order_summary__get_run", { runId: "run-001" }, viewed],
    ] as const;
    for (const [name, args, result] of cases) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).toBeFalsy();
      expect(response.structuredContent).toEqual(result);
      expect(JSON.parse(textOf(response))).toEqual(result);
    }
    expect(calls.map(([method, ...args]) => [method, ...args.slice(0, 3)])).toEqual([
      [
        "startRun",
        "order_summary",
        { orderId: "order-001" },
        { client: { name: "scripted-client", version: "1.2.3" } },
      ],
      // Each call on a run first reads the run, to check it fills this tool's contract.
      ["getRun", "run-001"],
      ["lookup", "run-001", "find_order", { orderId: "order-001" }],
      ["getRun", "run-001"],
      // As sent: the loop fills the defaults when it parses the offer.
      ["offer", "run-001", { values: { total: 1200 } }],
      ["getRun", "run-001"],
      ["submit", "run-001", "as_is"],
      ["getRun", "run-001"],
      ["getRun", "run-001"],
    ]);
  });

  it("routes each contract's calls to that contract, with each tool's defaults", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    await client.callTool({ name: "note_title__start_run", arguments: { input: { note: "n" } } });
    await client.callTool({
      name: "order_summary__find_customer",
      arguments: { runId: "order-r", args: { customerId: "c-001" } },
    });
    await client.callTool({ name: "note_title__submit", arguments: { runId: "note-r" } });
    expect(work(calls).map(([method, a, b]) => [method, a, b])).toEqual([
      ["startRun", "note_title", { note: "n" }],
      ["lookup", "order-r", "find_customer"],
      ["submit", "note-r", "complete"],
    ]);
  });

  it("refuses a call's own wrapping that doesn't parse, without calling the api", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const bad = [
      ["order_summary__start_run", { input: {}, runId: "run-001" }, 'takes input, not "runId"'],
      ["order_summary__find_order", { args: { orderId: "order-001" } }, "runId must be"],
      ["order_summary__offer", { runId: 7, values: {} }, "runId must be"],
      ["order_summary__submit", { runId: "run-001", now: true }, 'takes runId and mode, not "now"'],
      ["order_summary__get_run", { runId: "" }, "runId must be"],
      ["note_title__get_run", { runId: "run-001", extra: true }, 'takes runId, not "extra"'],
    ] as const;
    for (const [name, args, message] of bad) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).toBe(true);
      expect(textOf(response)).toMatch(/^invalid_call: /);
      expect(textOf(response)).toContain(message);
    }
    expect(calls).toEqual([]);
  });

  it("passes what the run takes to the loop as sent, for the loop to parse and record", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const sent = [
      ["order_summary__start_run", { input: {} }],
      ["order_summary__find_order", { runId: "run-001", args: { orderId: 7 } }],
      ["order_summary__find_order", { runId: "run-001" }],
      ["order_summary__offer", { runId: "run-001", values: { totl: "x" }, extra: 1 }],
      ["order_summary__submit", { runId: "run-001", mode: "later" }],
    ] as const;
    for (const [name, args] of sent) await client.callTool({ name, arguments: args });
    expect(work(calls).map(([method, ...args]) => [method, ...args.slice(0, 3)])).toEqual([
      ["startRun", "order_summary", {}, { client: { name: "scripted-client", version: "1.2.3" } }],
      ["lookup", "run-001", "find_order", { orderId: 7 }],
      ["lookup", "run-001", "find_order", undefined],
      ["offer", "run-001", { values: { totl: "x" }, extra: 1 }],
      ["submit", "run-001", "later"],
    ]);
  });

  it("refuses a run of another contract as invalid_call, before the call reaches it", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api);
    const across = [
      ["note_title__offer", { runId: "order-r", values: {} }],
      ["order_summary__find_order", { runId: "note-r", args: { orderId: "order-001" } }],
      ["note_title__submit", { runId: "order-r" }],
      ["order_summary__get_run", { runId: "note-r" }],
    ] as const;
    for (const [name, args] of across) {
      const response = await client.callTool({ name, arguments: args });
      expect(response.isError).toBe(true);
      expect(textOf(response)).toMatch(
        /^invalid_call: Run "(order|note)-r" fills \w+, not \w+; use/,
      );
    }
    expect(work(calls)).toEqual([]);
  });

  it("returns a RunError to the agent as a tool error carrying its code", async () => {
    const { api } = fakeApi({
      lookup: new RunError("lookup_failed", "find_order failed: the order service timed out"),
      submit: new RunError("run_closed", "Run run-001 is settled"),
    });
    const client = await connect(api);
    const lookupResult = await client.callTool({
      name: "order_summary__find_order",
      arguments: { runId: "run-001", args: { orderId: "order-001" } },
    });
    expect(lookupResult.isError).toBe(true);
    expect(lookupResult.structuredContent).toBeUndefined();
    expect(textOf(lookupResult)).toBe(
      "lookup_failed: find_order failed: the order service timed out",
    );
    const submitResult = await client.callTool({
      name: "order_summary__submit",
      arguments: { runId: "run-001" },
    });
    expect(textOf(submitResult)).toBe("run_closed: Run run-001 is settled");
  });

  it("returns any other error as a tool error without its message or stack", async () => {
    const heard: Array<[unknown, string]> = [];
    const boom = new Error("SQLITE_BUSY at /var/data/runs.db");
    const { api } = fakeApi({ getRun: boom });
    const client = await connect(api, { onError: (error, tool) => heard.push([error, tool]) });
    const response = await client.callTool({
      name: "order_summary__get_run",
      arguments: { runId: "run-001" },
    });
    expect(response.isError).toBe(true);
    expect(textOf(response)).toBe("internal_error: order_summary__get_run failed unexpectedly");
    expect(heard).toEqual([[boom, "order_summary__get_run"]]);
  });

  it("treats a result that breaks the output schema as an internal error", async () => {
    const { api } = fakeApi();
    const broken: RunApi = { ...api, getRun: async () => ({ ...viewed, status: "lost" }) as never };
    const client = await connect(broken);
    const response = await client.callTool({
      name: "order_summary__get_run",
      arguments: { runId: "run-001" },
    });
    expect(response.isError).toBe(true);
    expect(textOf(response)).toMatch(/^internal_error: /);
  });

  it("starts a run with the client's name and version from the handshake, and the label", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(api, { label: "trial" });
    await client.callTool({
      name: "order_summary__start_run",
      arguments: { input: { orderId: "order-001" } },
    });
    expect(calls).toEqual([
      [
        "startRun",
        "order_summary",
        { orderId: "order-001" },
        { client: { name: "scripted-client", version: "1.2.3" }, label: "trial" },
      ],
    ]);
  });

  it("passes only the client's name and version, whatever else it sends", async () => {
    const { api, calls } = fakeApi();
    const client = await connect(
      api,
      {},
      {
        name: "scripted-client",
        version: "2.0.0-rc.1",
        title: "A scripted client",
      },
    );
    await client.callTool({ name: "note_title__start_run", arguments: { input: { note: "n" } } });
    expect(calls[0]?.[3]).toEqual({ client: { name: "scripted-client", version: "2.0.0-rc.1" } });
  });

  it("starts the run without a client when the client sent no implementation info", async () => {
    const { api, calls } = fakeApi();
    const server = new McpServer({ name: "test-server", version: "0.0.1" });
    mountContractTools(server, api, contracts);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    open.push(server);
    // A raw call with no initialize, so the server never hears the client's implementation.
    const replies: JSONRPCMessage[] = [];
    const replied = new Promise<void>((resolve) => {
      clientSide.onmessage = (message) => {
        replies.push(message);
        resolve();
      };
    });
    await clientSide.start();
    await clientSide.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "note_title__start_run", arguments: { input: { note: "n" } } },
    });
    await replied;
    expect(replies).toMatchObject([{ id: 1, result: { structuredContent: started } }]);
    expect(calls).toEqual([["startRun", "note_title", { note: "n" }, {}]]);
  });

  it("refuses two contracts with one name", () => {
    const server = new McpServer({ name: "test-server", version: "0.0.1" });
    expect(() => mountContractTools(server, fakeApi().api, [noteTitle, noteTitle])).toThrow(
      /Two contracts are named "note_title"/,
    );
  });
});
