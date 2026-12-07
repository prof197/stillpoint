import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLoop,
  JUDGMENT_CHECK_ID,
  offerResultSchema,
  type ReviewApi,
  runViewSchema,
  submitResultSchema,
} from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  blockedGolden,
  contractModule,
  type Example,
  examples,
  expectedReasons,
  findingKey,
  type GoldenCase,
  reasonKeys,
  startOverTools,
  toolOf,
} from "./goldens.ts";
import { goldenJudgment, writeGoldenAnswers } from "./judgment.ts";
import { CLIENT, type StdioServer, serveOverStdio } from "./processes.ts";

// One `stillpoint serve` process hosts the examples, and a scripted client with no model fills
// every golden offer through its tools. The server runs on the real clock while the fixtures
// carry a start time; no example check reads the start time, so every golden route holds on the
// server as it does in the evals.

const LABEL = "e2e-stdio";

// The server answers a judgment from the answer cache it's given, which holds the golden
// offers' answers. Until serve wires that cache into its loop it refuses a judged contract, so
// the judged examples join the server once it does.
const served = examples.filter((example) => example.contract.judgment === undefined);
const REVIEWER = "reviewer-one";

let dir: string;
let server: StdioServer;
let ledger: SqliteLedger;
let review: ReviewApi;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "stillpoint-e2e-"));
  const db = join(dir, "ledger.db");
  const answers = join(dir, "answers.jsonl");
  await writeGoldenAnswers(served, answers);
  server = await serveOverStdio({ modules: served.map(contractModule), db, label: LABEL, answers });
  // The person's side, on the ledger the server writes; SQLite's WAL lets both open it.
  ledger = SqliteLedger.open(db);
  review = createLoop({
    ledger,
    contracts: served.map((example) => example.contract),
    // A review submits nothing, so this is never asked; a judged contract needs one all the same.
    judgment: await goldenJudgment(served),
    now: () => new Date().toISOString(),
    newRunId: () => {
      throw new Error("a review starts no runs");
    },
  });
}, 30_000);

afterAll(async () => {
  ledger?.close();
  await server?.close();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

const startGolden = (example: Example, golden: GoldenCase) =>
  startOverTools(server, example, golden);

async function getRun(example: Example, runId: string) {
  return runViewSchema.parse(await server.expectOk(toolOf(example, "get_run"), { runId }));
}

it("hosts every example's tools on one server", async () => {
  const { tools } = await server.client.listTools();
  const expected = served.flatMap(({ contract }) =>
    [
      "start_run",
      ...contract.lookups.map((lookup) => lookup.name),
      "offer",
      "submit",
      "get_run",
    ].map((name) => `${contract.name}__${name}`),
  );
  expect(tools.map((t) => t.name).sort()).toEqual(expected.sort());
});

describe.each(served)("$name", (example) => {
  it.each(example.golden)("routes $id as the golden offer says", async (golden) => {
    const { expected, submit } = golden.golden;
    const { runId, offer } = await startGolden(example, golden);

    const offered = await server.call(toolOf(example, "offer"), offer);
    // A bad value reaches validation over the tools too, as schema findings on a recorded offer.
    expect(offered.ok, offered.ok ? "" : offered.message).toBe(true);
    const result = offerResultSchema.parse(offered.ok ? offered.value : undefined);
    expect(result.outcome).toBe(expected.outcome);
    // The judgment runs at the submit, not at an offer.
    expect(result.findings.map(findingKey).sort()).toEqual(
      expected.findings
        .filter((finding) => finding.checkId !== JUDGMENT_CHECK_ID)
        .map(findingKey)
        .sort(),
    );
    expect([...result.missing].sort()).toEqual([...expected.missing].sort());

    const submitted = submitResultSchema.parse(
      await server.expectOk(toolOf(example, "submit"), { runId, mode: submit }),
    );
    expect(submitted.result).toBe(expected.route === "blocked" ? "blocked" : "review");
    expect(reasonKeys(submitted.reasons)).toEqual(expectedReasons(golden.golden));
    expect(submitted.values).toBeUndefined();

    const view = await getRun(example, runId);
    expect(view).toMatchObject({
      runId,
      contract: { name: example.contract.name, version: example.contract.version },
      status: expected.route === "blocked" ? "open" : "review",
      reasons: submitted.reasons,
    });
    expect(view.values).toBeUndefined();
    if (expected.route !== "settled") return;

    // Clean, but at assist: it settles only once a person approves the offer they saw.
    expect(reasonKeys(submitted.reasons)).toEqual(["assist"]);
    const approved = await review.approve(runId, { by: REVIEWER, offerSeq: result.offerSeq });
    expect(approved.status).toBe("settled");
    const settled = await getRun(example, runId);
    expect(settled.status).toBe("settled");
    expect(settled.values).toEqual(offer.values);
  });

  it("suspends a run for exhaustion at its blocked-submit limit", async () => {
    const golden = blockedGolden(example);
    const { runId, offer } = await startGolden(example, golden);
    await server.expectOk(toolOf(example, "offer"), offer);
    const blockers = expectedReasons(golden.golden);

    const submit = async () =>
      submitResultSchema.parse(
        await server.expectOk(toolOf(example, "submit"), { runId, mode: "complete" }),
      );
    for (const count of [1, 2]) {
      const blocked = await submit();
      expect(blocked).toMatchObject({ result: "blocked", blockedSubmits: count });
      expect(reasonKeys(blocked.reasons)).toEqual(blockers);
    }
    const suspended = await submit();
    expect(suspended).toMatchObject({ result: "review", blockedSubmits: 3, blockedSubmitLimit: 3 });
    expect(reasonKeys(suspended.reasons)).toEqual([...blockers, "exhausted 3 of 3"].sort());

    expect(await getRun(example, runId)).toMatchObject({
      status: "review",
      reasons: suspended.reasons,
    });
    const again = await server.call(toolOf(example, "submit"), { runId, mode: "complete" });
    expect(again).toMatchObject({ ok: false, message: expect.stringMatching(/^run_closed:/) });
  });
});

it("records the client's handshake and the server's label on every run", async () => {
  const runs = await ledger.runs();
  expect(runs.length).toBeGreaterThan(0);
  for (const run of runs) {
    expect(run.client).toEqual(CLIENT);
    expect(run.label).toBe(LABEL);
  }
});

it("logs no unexpected error", () => {
  expect(server.stderr()).toBe("");
});
