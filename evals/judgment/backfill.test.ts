import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CachedAnswers } from "stillpoint";
import {
  type Automated,
  casesOf,
  createLoop,
  defineContract,
  inputTokenBound,
  JUDGMENT_PRICES,
  type JudgmentSource,
  judgeCase,
  judgmentWorstCase,
  MemoryLedger,
  type StoredEvent,
  writeRunFiles,
} from "stillpoint";
import { afterEach, describe, expect, it } from "vitest";
import { Budget, inputTokenBound as budgetInputTokenBound } from "../agent/budget.ts";
import { readPrices } from "../agent/prices.ts";
import { formatAnswerTally, planBackfill, requestsOf } from "./backfill.ts";
import { type JudgmentFiles, judgmentsCommand } from "./command.ts";
import { contract, toyBase } from "./toy-contract.ts";

const REVIEWER: Automated = { kind: "automated", name: "known-values" };
const AT = "2026-06-01T09:00:00.000Z";

interface Play {
  readonly runId: string;
  readonly giftId: string;
  /** The values offered; absent for a run that never offers. */
  readonly values?: Record<string, string>;
  /** Text supplied with the offer, which the note cites. */
  readonly note?: string;
  readonly approve: boolean;
}

const PLAYS: readonly Play[] = [
  {
    runId: "run-001",
    giftId: "gift-001",
    values: { donorName: "Sample Donor", note: "Thank you, Sample Donor." },
    approve: true,
  },
  // The same work for the same gift: the same request, answered once.
  {
    runId: "run-002",
    giftId: "gift-001",
    values: { donorName: "Sample Donor", note: "Thank you, Sample Donor." },
    approve: true,
  },
  // Blocked: the note doesn't name the donor, so the judgment never reads it.
  {
    runId: "run-003",
    giftId: "gift-001",
    values: { donorName: "Sample Donor", note: "Thank you." },
    approve: false,
  },
  // Incomplete: no note at all.
  { runId: "run-004", giftId: "gift-001", values: { donorName: "Sample Donor" }, approve: false },
  {
    runId: "run-005",
    giftId: "gift-002",
    values: { donorName: "Other Sample", note: "Other Sample, thank you for the gift." },
    note: "The donor asked for a short note.",
    approve: true,
  },
  { runId: "run-006", giftId: "gift-002", approve: false },
];

/**
 * Each play filled through the loop and reviewed, as the agent-eval harness leaves runs. By
 * default no judgment call is answered, as for runs recorded before their contract had one.
 */
async function playRuns(
  plays: readonly Play[] = PLAYS,
  judgment: JudgmentSource = async () => ({
    ok: false,
    error: "Not answered in these tests",
    costUsd: 0,
  }),
): Promise<(readonly StoredEvent[])[]> {
  const ledger = new MemoryLedger();
  const runIds = plays.map((play) => play.runId);
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => AT,
    newRunId: () => runIds.shift() ?? "run-extra",
    judgment,
  });
  for (const play of plays) {
    const { runId } = await api.startRun(contract.name, { giftId: play.giftId });
    const { sourceId } = await api.lookup(runId, "find_gift", { giftId: play.giftId });
    if (play.values !== undefined) {
      const citations: Record<string, { source: string; at?: string }[]> = {
        donorName: [{ source: sourceId, at: "donorName" }],
      };
      if (play.values.note !== undefined) {
        citations.note = [{ source: sourceId }];
        if (play.note !== undefined) citations.note.push({ source: "note-1" });
      }
      const offered = await api.offer(runId, {
        values: play.values,
        citations,
        supplied: play.note === undefined ? [] : [{ id: "note-1", text: play.note }],
      });
      while ((await api.submit(runId, "complete")).result === "blocked");
      if (play.approve) {
        await api.approve(runId, { by: REVIEWER, offerSeq: offered.offerSeq });
        continue;
      }
    }
    // A run with no offer waits for review only once it is submitted as it is.
    if (play.values === undefined) await api.submit(runId, "as_is");
    await api.reject(runId, { by: REVIEWER, reason: "Not right" });
  }
  return Promise.all(plays.map((play) => ledger.events(play.runId)));
}

/** The keys judgeCase asks for on the runs' cases, found apart from the backfill. */
function keysJudgeCaseAsks(runs: readonly (readonly StoredEvent[])[]): string[] {
  const keys: string[] = [];
  for (const events of runs) {
    for (const labeled of casesOf(events)) {
      judgeCase(contract, labeled, {
        answers: (key) => {
          keys.push(key);
          return undefined;
        },
      });
    }
  }
  return keys;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-judgments-"));
  dirs.push(dir);
  return dir;
}

describe("the backfill's requests", () => {
  it("are exactly those judgeCase asks for on the same cases, each once", async () => {
    const runs = await playRuns();
    const { asked, requests } = requestsOf(contract, runs);
    const expected = keysJudgeCaseAsks(runs);
    expect(asked.map((c) => c.key)).toEqual(expected);
    expect(asked.map((c) => c.runId)).toEqual(["run-001", "run-002", "run-005"]);
    expect(requests.map((r) => r.request.key)).toEqual([...new Set(expected)]);
    expect(requests.map((r) => r.runId)).toEqual(["run-001", "run-005"]);
  });

  it("carry the judged values and the sources they cite, supplied text included", async () => {
    const { requests } = requestsOf(contract, await playRuns());
    expect(requests[1]?.request.values).toEqual({ note: "Other Sample, thank you for the gift." });
    expect(requests[1]?.request.sources).toEqual([
      {
        kind: "lookup",
        lookup: "find_gift",
        content: { donorName: "Other Sample", cents: 25_000 },
      },
      { kind: "supplied", content: "The donor asked for a short note." },
    ]);
  });

  it("leave out a case its run judged live, whose answers replay reads from the run", async () => {
    const answered: JudgmentSource = async () => ({
      ok: true,
      answers: { warm: true, register: "plain" },
      cached: false,
      costUsd: 0,
    });
    const runs = await playRuns(PLAYS, answered);
    expect(keysJudgeCaseAsks(runs)).toHaveLength(3);
    expect(requestsOf(contract, runs)).toEqual({ asked: [], requests: [] });
  });

  it("are none for a contract without a judgment", async () => {
    expect(requestsOf(defineContract(toyBase), await playRuns()).requests).toEqual([]);
  });

  it("leave out what the cache holds, and bound what's left", async () => {
    const runs = await playRuns();
    const { requests } = requestsOf(contract, runs);
    const first = requests[0]?.request;
    const second = requests[1]?.request;
    if (first === undefined || second === undefined) throw new Error("two requests expected");
    const plan = planBackfill(contract, runs, new Set([first.key]));
    expect(plan).toMatchObject({ cases: 3, requests: 2, cached: 1 });
    expect(plan.missing.map((m) => m.request.key)).toEqual([second.key]);
    const bound = judgmentWorstCase(second);
    if (!bound.ok) throw new Error(bound.error);
    expect(plan.worstUsd).toBe(bound.worst.costUsd);
    expect(plan.expectedUsd).toBeGreaterThan(0);
    expect(plan.expectedUsd).toBeLessThan(plan.worstUsd);
  });
});

describe("the answer tally", () => {
  it("counts each question's answers over the requests the cache holds, in order", async () => {
    const runs = await playRuns();
    const [first, second] = requestsOf(contract, runs).requests.map(({ request }) => request.key);
    if (first === undefined || second === undefined) throw new Error("two requests expected");
    const model = { provider: "anthropic", id: "claude-sonnet-5-5" };
    const cached = (key: string, answers: CachedAnswers["answers"]): [string, CachedAnswers] => [
      key,
      { key, model, answers, costUsd: 0, at: AT },
    ];
    const cache = new Map([cached(first, { warm: false, register: "plain" })]);
    expect(formatAnswerTally(contract, runs, cache)).toEqual([
      "toy_note@1: the cache answers 1 of the 2 distinct requests its runs recorded no answers for.",
      "  warm: no ×1",
      "  register: plain ×1",
    ]);
    cache.set(...cached(second, { warm: true, register: "plain" }));
    expect(formatAnswerTally(contract, runs, cache).slice(1)).toEqual([
      "  warm: no ×1, yes ×1",
      "  register: plain ×2",
    ]);
  });
});

describe("judgment costs", () => {
  it("are priced as the agent evals' spend cap prices them", async () => {
    const table = readPrices();
    for (const [key, price] of Object.entries(JUDGMENT_PRICES)) {
      expect(table.models[key], key).toMatchObject({
        inputUsdPerMTok: price.inputUsdPerMTok,
        outputUsdPerMTok: price.outputUsdPerMTok,
      });
    }
    expect(inputTokenBound(12_345)).toBe(budgetInputTokenBound(12_345));
    const { requests } = requestsOf(contract, await playRuns());
    const request = requests[0]?.request;
    if (request === undefined) throw new Error("a request expected");
    const bound = judgmentWorstCase(request);
    if (!bound.ok) throw new Error(bound.error);
    const budget = new Budget({
      log: join(tempDir(), "spend.jsonl"),
      prices: readPrices,
      now: () => AT,
    });
    expect(
      budget.worstCase({
        provider: "anthropic",
        model: request.model.id,
        bodyBytes: bound.bodyBytes,
        outputTokens: bound.worst.outputTokens,
      }).costUsd,
    ).toBeCloseTo(bound.worst.costUsd, 12);
  });
});

const FAKE_KEY = "test-key-not-real";

/** A fetch answering every call alike, counting the calls. */
function fakeFetch() {
  const sent: string[] = [];
  const fetch = async (input: string | URL | Request) => {
    sent.push(String(input));
    return new Response(
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: JSON.stringify({ warm: true, register: "plain" }) }],
        stop_reason: "end_turn",
        usage: { input_tokens: 1_000, output_tokens: 300 },
      }),
    );
  };
  return { fetch: fetch as typeof globalThis.fetch, sent };
}

async function filesFor(dir: string, judged = contract): Promise<JudgmentFiles> {
  const ledger = new MemoryLedger();
  for (const events of await playRuns()) {
    for (const { seq: _, ...event } of events) {
      await ledger.append(event as Parameters<MemoryLedger["append"]>[0]);
    }
  }
  const ledgersDir = join(dir, "ledgers");
  await writeRunFiles(ledger, ledgersDir);
  return {
    contract: judged,
    ledgersDir,
    answersFile: join(dir, "answers.jsonl"),
    spendLog: join(dir, "spend.jsonl"),
    prices: readPrices,
  };
}

describe("npm run judgments", () => {
  it("is a dry run by default: it counts and costs, and calls nothing", async () => {
    const files = await filesFor(tempDir());
    const { fetch, sent } = fakeFetch();
    const { output, exitCode } = await judgmentsCommand(files, [], {
      now: () => AT,
      fetch,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
    });
    expect(exitCode).toBe(0);
    expect(output).toContain("toy_note@1: 3 recorded cases need judgment, 2 distinct requests.");
    expect(output).toContain("0 cached, 2 to answer.");
    expect(output).toMatch(/Worst case \$\d+\.\d{4}; expected \$\d+\.\d{4}/);
    expect(output).toContain(
      "toy_note@1: the cache answers 0 of the 2 distinct requests its runs recorded no answers for.",
    );
    expect(output).toContain("Dry run: nothing was called.");
    expect(sent).toEqual([]);
    expect(existsSync(files.answersFile)).toBe(false);
    expect(existsSync(files.spendLog)).toBe(false);
  });

  it("with --live, answers the missing requests within the cap and keeps them", async () => {
    const files = await filesFor(tempDir());
    const { fetch, sent } = fakeFetch();
    const deps = { now: () => AT, fetch, env: { ANTHROPIC_API_KEY: FAKE_KEY } };
    const { output, exitCode } = await judgmentsCommand(files, ["--live"], deps);
    expect(output).toContain("Answered 2 of 2 for $0.0100");
    expect(exitCode).toBe(0);
    expect(sent).toHaveLength(2);
    const kept = readFileSync(files.answersFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(kept.map((entry) => entry.answers)).toEqual([
      { warm: true, register: "plain" },
      { warm: true, register: "plain" },
    ]);
    const spend = readFileSync(String(files.spendLog), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(spend.map((line) => [line.runId, line.model, line.costUsd])).toEqual([
      ["judgment-run-001", "claude-sonnet-5-5", 0.005],
      ["judgment-run-005", "claude-sonnet-5-5", 0.005],
    ]);

    // A second run finds every answer cached and calls nothing.
    const again = await judgmentsCommand(files, ["--live"], deps);
    expect(again.output).toContain("2 cached, 0 to answer.");
    expect(again.output).toContain("Every request is cached; nothing was called.");
    expect(sent).toHaveLength(2);
  });

  it("stops at the spend cap, sending nothing that could pass it", async () => {
    const files = await filesFor(tempDir());
    writeFileSync(
      files.spendLog,
      `${JSON.stringify({
        at: AT,
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        runId: "run-earlier",
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 39.999,
      })}\n`,
    );
    const { fetch, sent } = fakeFetch();
    const { output, exitCode } = await judgmentsCommand(files, ["--live"], {
      now: () => AT,
      fetch,
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
    });
    expect(exitCode).toBe(1);
    expect(output).toContain("Answered 0 of 2");
    expect(output).toMatch(/Stopped: spend cap/);
    expect(sent).toEqual([]);
    expect(existsSync(files.answersFile)).toBe(false);
  });

  it("refuses --live without the key, before any call", async () => {
    const files = await filesFor(tempDir());
    const { fetch, sent } = fakeFetch();
    const { output, exitCode } = await judgmentsCommand(files, ["--live"], {
      now: () => AT,
      fetch,
      env: {},
    });
    expect(exitCode).toBe(1);
    expect(output).toContain("Live judgment needs ANTHROPIC_API_KEY in the environment");
    expect(sent).toEqual([]);
  });

  it("says there is nothing to answer for a contract without a judgment", async () => {
    const files = await filesFor(tempDir(), defineContract(toyBase));
    const { output, exitCode } = await judgmentsCommand(files, [], { now: () => AT });
    expect(exitCode).toBe(0);
    expect(output).toBe("toy_note@1 has no judgment; there is nothing to answer.");
  });

  it("refuses an argument it doesn't take", async () => {
    const files = await filesFor(tempDir());
    const { exitCode } = await judgmentsCommand(files, ["--write"], { now: () => AT });
    expect(exitCode).toBe(2);
  });
});
