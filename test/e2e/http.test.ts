import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createLoop,
  MemoryLedger,
  offerResultSchema,
  runViewSchema,
  startedRunSchema,
  submitResultSchema,
} from "stillpoint";
import { afterEach, expect, it } from "vitest";
import { examples, goldenNamed, reasonKeys, startOverTools, toolOf } from "./goldens.ts";
import { hostContractTools } from "./http-host.ts";
import { connect, type Session } from "./processes.ts";

// The contract tools inside the SDK's own McpServer, over its Streamable HTTP transport. Each
// client's fetch hands its Request straight to the host, so the HTTP protocol runs end to end,
// sessions and headers included, without opening a socket.

const split = examples.find((example) => example.name === "expense-split");
if (split === undefined) throw new Error("no expense-split example");

const ledger = new MemoryLedger();
let runs = 0;
const loop = createLoop({
  ledger,
  contracts: [split.contract],
  now: () => "2026-01-01T09:00:00Z",
  newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
});
const handle = hostContractTools(loop, [split.contract], { label: "http" });

const open: { transport: StreamableHTTPClientTransport; session: Session }[] = [];

async function connectOverHttp(name: string, version: string): Promise<Session> {
  const transport = new StreamableHTTPClientTransport(new URL("http://host.test/mcp"), {
    fetch: (url, init) => handle(new Request(url, init)),
  });
  const session = await connect(transport, { name, version });
  open.push({ transport, session });
  return session;
}

afterEach(async () => {
  for (const { transport, session } of open.splice(0)) {
    await transport.terminateSession();
    await session.close();
  }
});

it("fills a run to settled at review over HTTP", async () => {
  const http = await connectOverHttp("http-client", "2.1.0");
  const { tools } = await http.client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    "app_status",
    "expense_split__start_run",
    "expense_split__get_expenses",
    "expense_split__offer",
    "expense_split__submit",
    "expense_split__get_run",
  ]);

  const id = "settled-even-split";
  const golden = goldenNamed(split, id);
  const { runId, offer } = await startOverTools(http, split, { id, golden });
  const { offerSeq } = offerResultSchema.parse(await http.expectOk(toolOf(split, "offer"), offer));
  const submitted = submitResultSchema.parse(
    await http.expectOk(toolOf(split, "submit"), { runId, mode: "complete" }),
  );
  expect(submitted.result).toBe("review");
  expect(reasonKeys(submitted.reasons)).toEqual(["assist"]);

  await loop.approve(runId, { by: "reviewer-one", offerSeq });
  const view = runViewSchema.parse(await http.expectOk(toolOf(split, "get_run"), { runId }));
  expect(view).toMatchObject({ status: "settled", values: golden.offer.values });

  const [start] = await ledger.events(runId);
  expect(start).toMatchObject({
    type: "run_started",
    client: { name: "http-client", version: "2.1.0" },
    label: "http",
  });
});

it("records each session's own client", async () => {
  const first = await connectOverHttp("first-client", "1.0.0");
  const second = await connectOverHttp("second-client", "3.0.0");
  const input = { input: { tripId: "trip-001" } };
  const started = await Promise.all(
    [first, second].map(
      async (session) =>
        startedRunSchema.parse(await session.expectOk(toolOf(split, "start_run"), input)).runId,
    ),
  );
  const clients = await Promise.all(
    started.map(async (runId) => {
      const [start] = await ledger.events(runId);
      return start?.type === "run_started" ? start.client : undefined;
    }),
  );
  expect(clients).toEqual([
    { name: "first-client", version: "1.0.0" },
    { name: "second-client", version: "3.0.0" },
  ]);
});
