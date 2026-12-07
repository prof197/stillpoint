import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentEvalInput,
  createLoop,
  type JudgmentSource,
  MemoryLedger,
  run,
} from "stillpoint";
import { afterEach, describe, expect, it } from "vitest";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { replay } from "../replay/replay.ts";
import { SUBMIT_TOOL } from "./agent.ts";
import { SPEND_CAP_USD } from "./budget.ts";
import { EVAL_CONTRACTS, evalContract, readInputs } from "./contracts.ts";
import { runHarness } from "./harness.ts";
import { anthropicFulfiller } from "./providers/anthropic.ts";
import { type Results, type RunResult, resultsSchema } from "./results.ts";
import {
  CONTRACTS,
  FAKE_KEY,
  type Move,
  passingJudgment,
  provenOffer,
  scriptedFetch,
  TEST_MODELS,
  tempDir,
  testBudget,
  testDeps,
} from "./testing.ts";

// The harness end to end, against a scripted provider: each input run through the run wrapper,
// reviewed by the automated reviewer, scored, and written as ledgers, results and spend, all in
// a temporary folder.

let remove = () => {};
afterEach(() => remove());

function inputOf(contract: string, id: string): AgentEvalInput {
  const found = readInputs(evalContract(contract)).find((input) => input.id === id);
  if (found === undefined) throw new Error(`No input ${contract} ${id}`);
  return found;
}

/** An honest agent's moves: every lookup, then the right values, cited. */
async function honest(input: AgentEvalInput, extra: Record<string, never> = {}): Promise<Move[]> {
  const { contract } = evalContract(input.contract);
  const proof = await provenOffer(contract, input, extra);
  return [{ calls: proof.calls }, { calls: [{ name: SUBMIT_TOOL, args: proof.offer }] }];
}

/** The expense split's transfers as plain code settles them, for a complete offer. */
async function transfersFor(input: AgentEvalInput) {
  const { contract } = evalContract("expense_split");
  const loop = createLoop({
    ledger: new MemoryLedger(),
    contracts: [contract],
    now: () => "2026-12-01T09:00:00Z",
    newRunId: () => "split",
  });
  const outcome = await run(contract, input.input as { tripId: string }, splitter, { api: loop });
  const values = outcome.attempts.at(-1)?.offer.values as { transfers: never } | undefined;
  if (values === undefined) throw new Error("plain_splitter made no offer");
  return values.transfers;
}

async function harness(
  inputs: readonly AgentEvalInput[],
  moves: readonly Move[],
  spentUsd = 0,
  judgment?: JudgmentSource,
) {
  const temp = tempDir();
  remove = temp.remove;
  const budget = testBudget(temp.dir);
  if (spentUsd > 0) {
    const line = {
      at: "2026-11-30T09:00:00Z",
      provider: "anthropic",
      model: "claude-test",
      runId: "earlier",
      inputTokens: 1,
      outputTokens: 1,
      costUsd: spentUsd,
    };
    appendFileSync(join(temp.dir, "spend.jsonl"), `${JSON.stringify(line)}\n`);
  }
  const fake = scriptedFetch("anthropic", moves);
  const fulfiller = anthropicFulfiller(TEST_MODELS.anthropic, testDeps(fake, budget));
  const ledgersDir = join(temp.dir, "ledgers");
  const resultsFile = join(temp.dir, "results.json");
  const logged: string[] = [];
  const results = await runHarness({
    inputs,
    agents: [{ provider: "anthropic", model: "claude-test", fulfiller }],
    budget,
    now: () => "2026-12-01T09:00:00Z",
    session: "run-test",
    ledgersDir,
    resultsFile,
    ...(judgment !== undefined && { judgment }),
    log: (line) => logged.push(line),
  });
  return { dir: temp.dir, fake, budget, results, ledgersDir, resultsFile, logged };
}

function byInput(results: Results): Map<string, RunResult[]> {
  const map = new Map<string, RunResult[]>();
  for (const result of results.runs)
    map.set(result.inputId, [...(map.get(result.inputId) ?? []), result]);
  return map;
}

/** Every file the harness wrote, read whole. */
function writtenText(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

describe("runHarness", () => {
  it("runs, reviews and scores each input, and writes what replay reads back", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const meeting = inputOf("meeting_action_items", "mtg-001");
    const expense = inputOf("expense_split", "trip-001");
    const wrong = inputOf("invoice_from_po", "job-007-first");
    const wrongOffer = await provenOffer(evalContract("invoice_from_po").contract, wrong, {
      totalCents: 1,
    } as never);
    const submitWrong = { calls: [{ name: SUBMIT_TOOL, args: wrongOffer.offer }] };
    const moves = [
      ...(await honest(invoice)),
      ...(await honest(meeting)),
      ...(await honest(expense, { transfers: await transfersFor(expense) })),
      { calls: wrongOffer.calls },
      submitWrong,
      submitWrong,
      submitWrong,
    ];
    const { fake, results, ledgersDir, resultsFile, dir, logged } = await harness(
      [invoice, meeting, expense, wrong],
      moves,
    );

    expect(fake.left()).toBe(0);
    const outcomes = results.runs.map((result) => [result.inputId, result.outcome]);
    expect(outcomes).toEqual([
      ["trip-001", expect.objectContaining({ kind: "scored", cell: "good" })],
      ["job-004-first", expect.objectContaining({ kind: "scored", cell: "good" })],
      [
        "job-007-first",
        expect.objectContaining({ kind: "scored", cell: "caught", wrongFields: ["totalCents"] }),
      ],
      ["mtg-001", expect.objectContaining({ kind: "scored", cell: "good" })],
    ]);
    const runs = byInput(results);
    expect(runs.get("trip-001")?.[0]?.outcome).toMatchObject({ unscored: ["transfers"] });
    expect(runs.get("mtg-001")?.[0]).toMatchObject({
      unscoredParts: ["items.task", "items.quote"],
      outcome: { unscored: ["items.quote", "items.task"] },
    });
    expect(runs.get("job-004-first")?.[0]?.unscoredParts).toBeUndefined();
    for (const result of results.runs) {
      expect(result.runId).toMatch(/^run-test-\d{3}-anthropic-[A-Za-z0-9._-]+$/);
      expect(result.costUsd).toBeGreaterThan(0);
    }
    expect(logged).toHaveLength(4);

    // The results file holds the same, and replay scores every case the same way again.
    const written = resultsSchema.parse(JSON.parse(readFileSync(resultsFile, "utf8")));
    expect(written).toEqual(results);
    const report = replay({ results: written.runs, ledgersDir, contracts: CONTRACTS });
    expect(report.errors).toEqual([]);
    expect(report.runFiles).toBe(4);
    // The meeting run's unscored parts travel with its result, so it comes back as recorded too.
    expect(report.moved).toEqual([]);

    // Each run's review is labeled automated, never a person's.
    const ledger = readFileSync(
      join(ledgersDir, "invoice_from_po", `${runs.get("job-007-first")?.[0]?.runId}.jsonl`),
      "utf8",
    );
    expect(ledger).toContain('"kind":"automated","name":"known-values"');
    expect(writtenText(dir)).not.toContain(FAKE_KEY);
  });

  it("refuses a judged contract's inputs without a judgment source, before any run", async () => {
    const donor = inputOf("donor_thank_you", "gift-001");
    const expense = inputOf("expense_split", "trip-001");
    const temp = tempDir();
    remove = temp.remove;
    const fake = scriptedFetch("anthropic", []);
    const budget = testBudget(temp.dir);
    await expect(
      runHarness({
        inputs: [expense, donor],
        agents: [
          {
            provider: "anthropic",
            model: "claude-test",
            fulfiller: anthropicFulfiller(TEST_MODELS.anthropic, testDeps(fake, budget)),
          },
        ],
        budget,
        now: () => "2026-12-01T09:00:00Z",
        session: "run-test",
        ledgersDir: join(temp.dir, "ledgers"),
        resultsFile: join(temp.dir, "results.json"),
      }),
    ).rejects.toThrow(
      "donor_thank_you has a judgment, and the harness has no judgment source to answer it",
    );
    expect(fake.sent).toEqual([]);
    expect(existsSync(join(temp.dir, "results.json"))).toBe(false);
  });

  it("runs, reviews and scores a judged contract's input with the source it's given", async () => {
    const donor = inputOf("donor_thank_you", "gift-001");
    const letter =
      "Dear Alpha Sample,\n\nThank you for your gift of $500.00 to the Example Fund. You received no goods or services in return.";
    const { results, fake } = await harness(
      [donor],
      await honest(donor, { letter } as never),
      0,
      passingJudgment,
    );
    expect(fake.left()).toBe(0);
    expect(results.runs.map((result) => [result.inputId, result.outcome])).toEqual([
      ["gift-001", expect.objectContaining({ kind: "scored", cell: "good", unscored: ["letter"] })],
    ]);
  });

  it("retries a run a provider error left unfinished once, as a fresh run, keeping both", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const { results, ledgersDir, fake } = await harness(
      [invoice],
      [
        {
          status: 503,
          body: { type: "error", error: { type: "overloaded_error", message: "busy" } },
        },
        ...(await honest(invoice)),
      ],
    );
    expect(fake.left()).toBe(0);
    const [first, retry] = results.runs;
    expect(first?.runId).toBe("run-test-001-anthropic-job-004-first");
    expect(retry?.runId).toBe("run-test-002-anthropic-job-004-first");
    expect(first?.outcome).toEqual({
      kind: "unfinished",
      reason:
        "provider error: anthropic: HTTP 503: overloaded_error: busy; retried as run-test-002-anthropic-job-004-first",
    });
    expect(retry?.outcome).toMatchObject({ kind: "scored", cell: "good" });
    expect(readdirSync(join(ledgersDir, "invoice_from_po")).sort()).toEqual([
      "run-test-001-anthropic-job-004-first.jsonl",
      "run-test-002-anthropic-job-004-first.jsonl",
    ]);
  });

  it("retries a network failure and a malformed reply the same way, and only once", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const { results, fake } = await harness(
      [invoice],
      [{ throws: "socket hang up" }, { status: 200, body: { not: "a message" } }],
    );
    expect(fake.left()).toBe(0);
    expect(results.runs.map((result) => result.outcome)).toEqual([
      {
        kind: "unfinished",
        reason:
          "provider error: anthropic: the request failed: socket hang up; retried as run-test-002-anthropic-job-004-first",
      },
      {
        kind: "unfinished",
        reason: expect.stringMatching(
          /^provider error: anthropic: a reply that doesn't match the API/,
        ),
      },
    ]);
    // A call whose usage is unknown is counted at its worst case.
    expect(results.runs.every((result) => result.costUsd > 0)).toBe(true);
  });

  it("doesn't retry a request the provider refused for good", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const { results } = await harness(
      [invoice],
      [
        {
          status: 400,
          body: { type: "error", error: { type: "invalid_request_error", message: "no" } },
        },
      ],
    );
    expect(results.runs.map((result) => result.outcome)).toEqual([
      {
        kind: "unfinished",
        reason: "provider error: anthropic: HTTP 400: invalid_request_error: no",
      },
    ]);
  });

  it("never retries the spend cap, and sends nothing past it", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const { results, fake, budget } = await harness([invoice], [], SPEND_CAP_USD - 0.001);
    expect(fake.sent).toHaveLength(0);
    expect(results.runs.map((result) => result.outcome)).toEqual([
      { kind: "unfinished", reason: "spend cap" },
    ]);
    expect(budget.lines()).toHaveLength(1);
  });

  it("submits the agent's own failure as it stands, then reviews and scores it", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const { results } = await harness([invoice], [{ text: "No.", stop: "refusal" }]);
    expect(results.runs[0]?.outcome).toMatchObject({ kind: "scored", cell: "caught" });
  });

  it("merges a later session's runs into the results file, in order", async () => {
    const invoice = inputOf("invoice_from_po", "job-004-first");
    const first = await harness([invoice], await honest(invoice));
    const keep = remove;
    remove = () => {};
    const fake = scriptedFetch("anthropic", await honest(invoice));
    const budget = testBudget(first.dir);
    const merged = await runHarness({
      inputs: [invoice],
      agents: [
        {
          provider: "anthropic",
          model: "claude-test",
          fulfiller: anthropicFulfiller(TEST_MODELS.anthropic, testDeps(fake, budget)),
        },
      ],
      budget,
      now: () => "2026-12-02T09:00:00Z",
      session: "run-later",
      ledgersDir: first.ledgersDir,
      resultsFile: first.resultsFile,
    });
    remove = keep;
    expect(merged.runs.map((result) => result.runId)).toEqual([
      "run-later-001-anthropic-job-004-first",
      "run-test-001-anthropic-job-004-first",
    ]);
    expect(existsSync(first.resultsFile)).toBe(true);
  });

  it("knows every contract it has inputs for", () => {
    for (const entry of EVAL_CONTRACTS) expect(readInputs(entry).length).toBeGreaterThan(0);
  });
});
