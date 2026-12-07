import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createLoop,
  createServer,
  type FulfillContext,
  type JudgmentSource,
  MemoryLedger,
  type OfferInput,
  RunAttemptError,
  RunError,
  run,
  type StoredEvent,
  scriptedFulfiller,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import {
  type Example,
  examples,
  fixtureOf,
  goldenNamed,
  lookUp,
  offerFor,
  toolOf,
} from "./goldens.ts";
import { goldenJudgment } from "./judgment.ts";

// One agent's behavior, played through the MCP tools and through the run wrapper: a lookup with
// malformed arguments, the lookups the fixture needs, an offer with a value its field's schema
// refuses, a blocked submit, then something that isn't an offer at all. Both paths must leave
// the same record and give the agent the same errors.

const example: Example = (() => {
  const found = examples.find((e) => e.name === "expense-split");
  if (found === undefined) throw new Error("no expense-split example");
  return found;
})();
const golden = goldenNamed(example, "blocked-fractional-cents");
const fixture = fixtureOf(example, golden);
const LOOKUP = "get_expenses";
const MALFORMED_ARGS = { tripId: 7 };
const NOT_AN_OFFER = { values: {}, notes: "see the receipts" };

function loopOn(ledger: MemoryLedger, on: Example = example, judgment?: JudgmentSource) {
  let runs = 0;
  return createLoop({
    ledger,
    contracts: [on.contract],
    ...(judgment === undefined ? {} : { judgment }),
    now: () => "2026-01-01T09:00:00Z",
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
}

/** The run as both paths record it, without what says which path it came by. */
function comparable(events: readonly StoredEvent[]): unknown[] {
  return events.map((event) => {
    if (event.type !== "run_started") return event;
    const { population: _p, client: _c, fulfiller: _f, label: _l, ...rest } = event;
    return rest;
  });
}

async function overTools() {
  const ledger = new MemoryLedger();
  const server = createServer(loopOn(ledger), [example.contract]);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "scripted-agent", version: "1.0.0" });
  await client.connect(clientSide);
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name: toolOf(example, tool), arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    return { error: result.isError === true ? text : undefined, value: result.structuredContent };
  };

  const started = await call("start_run", { input: fixture.input });
  const runId = (started.value as { runId: string }).runId;
  const errors = [(await call(LOOKUP, { runId, args: MALFORMED_ARGS })).error];
  const ids = await lookUp(fixture, async (lookup, args) => {
    const looked = await call(lookup, { runId, args });
    return looked.value as { sourceId: string; result: never };
  });
  await call("offer", { runId, ...offerFor(golden, fixture, ids) });
  await call("submit", { runId, mode: "complete" });
  errors.push((await call("offer", { runId, ...NOT_AN_OFFER })).error);
  await client.close();
  return { events: await ledger.events(runId), errors };
}

async function throughWrapper() {
  const ledger = new MemoryLedger();
  const errors: (string | undefined)[] = [];
  const asSent = (error: unknown) => {
    if (!(error instanceof RunError)) throw error;
    return `${error.code}: ${error.message}`;
  };
  const fulfiller = scriptedFulfiller({
    name: "same_agent",
    config: {},
    steps: [
      async ({ lookup }: FulfillContext): Promise<OfferInput> => {
        errors.push(await lookup(LOOKUP, MALFORMED_ARGS).then(() => undefined, asSent));
        return offerFor(golden, fixture, await lookUp(fixture, lookup));
      },
      async () => NOT_AN_OFFER as never,
    ],
  });
  const stopped = await run(example.contract, fixture.input as never, fulfiller, {
    api: loopOn(ledger),
  }).catch((error: unknown) => error);
  if (!(stopped instanceof RunAttemptError)) throw new Error("the run should stop on attempt 2");
  errors.push(asSent(stopped.cause));
  return { events: await ledger.events(stopped.runId), errors };
}

describe("the same agent behavior, over MCP and through the run wrapper", () => {
  it("leaves the same record and gives the same errors", async () => {
    const tools = await overTools();
    const wrapper = await throughWrapper();

    expect(tools.events.map((event) => event.type)).toEqual([
      "run_started",
      "lookup_called",
      "lookup_called",
      "offer_made",
      "submitted",
      "offer_refused",
    ]);
    expect(comparable(tools.events)).toEqual(comparable(wrapper.events));

    expect(tools.errors).toEqual(wrapper.errors);
    expect(tools.errors).toEqual([
      expect.stringMatching(/^invalid_args: .*tripId/s),
      expect.stringMatching(/^invalid_offer: .*notes/s),
    ]);
    const offered = tools.events.find((event) => event.type === "offer_made");
    expect(offered?.validation.findings.map((finding) => finding.checkId)).toContain("schema");
  });
});

// A judged run, played both ways: the lookups, an offer the judgment flags, and a submit. The
// judged event and the judgment the submit records must match, so a run's judgment doesn't
// depend on which path its agent took.
describe("a judged run, over MCP and through the run wrapper", () => {
  const donor: Example = (() => {
    const found = examples.find((e) => e.name === "donor-letter");
    if (found === undefined) throw new Error("no donor-letter example");
    return found;
  })();
  const flagged = goldenNamed(donor, "review-one-miss-at-a-thousand");
  const donorFixture = fixtureOf(donor, flagged);

  async function judgedOverTools() {
    const ledger = new MemoryLedger();
    const loop = loopOn(ledger, donor, await goldenJudgment([donor]));
    const server = createServer(loop, [donor.contract]);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "scripted-agent", version: "1.0.0" });
    await client.connect(clientSide);
    const call = async (tool: string, args: Record<string, unknown>) =>
      (await client.callTool({ name: toolOf(donor, tool), arguments: args })).structuredContent;
    const { runId } = (await call("start_run", { input: donorFixture.input })) as { runId: string };
    const ids = await lookUp(
      donorFixture,
      async (lookup, args) => (await call(lookup, { runId, args })) as never,
    );
    await call("offer", { runId, ...offerFor(flagged, donorFixture, ids) });
    await call("submit", { runId, mode: "complete" });
    await client.close();
    return ledger.events(runId);
  }

  async function judgedThroughWrapper() {
    const ledger = new MemoryLedger();
    const fulfiller = scriptedFulfiller({
      name: "same_agent",
      config: {},
      steps: [
        async ({ lookup }: FulfillContext): Promise<OfferInput> =>
          offerFor(flagged, donorFixture, await lookUp(donorFixture, lookup)),
      ],
    });
    const outcome = await run(donor.contract, donorFixture.input as never, fulfiller, {
      api: loopOn(ledger, donor, await goldenJudgment([donor])),
    });
    return ledger.events(outcome.runId);
  }

  it("records the same judgment and routes the run alike", async () => {
    const tools = await judgedOverTools();
    const wrapper = await judgedThroughWrapper();
    expect(tools.map((event) => event.type)).toEqual([
      "run_started",
      "lookup_called",
      "offer_made",
      "judged",
      "submitted",
    ]);
    expect(comparable(tools)).toEqual(comparable(wrapper));
    const submitted = tools.find((event) => event.type === "submitted");
    expect(submitted).toMatchObject({
      result: "review",
      judgment: { findings: [{ checkId: "judgment", severity: "flag", path: ["letter"] }] },
    });
  });
});
