import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLoop, MemoryLedger, RunAttemptError, run } from "stillpoint";
import { afterEach, describe, expect, it } from "vitest";
import {
  Budget,
  inputTokenBound,
  SPEND_CAP_USD,
  SpendCapError,
  spendLineSchema,
} from "./budget.ts";
import { evalContract, readInputs } from "./contracts.ts";
import { costOf, readPrices, UnpricedModelError } from "./prices.ts";
import { anthropicFulfiller } from "./providers/anthropic.ts";
import {
  scriptedFetch,
  TEST_MODELS,
  TEST_PRICES,
  tempDir,
  testBudget,
  testDeps,
} from "./testing.ts";

let remove = () => {};
afterEach(() => remove());

function temp() {
  const made = tempDir();
  remove = made.remove;
  return made.dir;
}

const bound = {
  provider: "anthropic",
  model: "claude-test",
  bodyBytes: 10_000,
  outputTokens: 2_000,
} as const;

/** Spend already logged, as one line for an earlier run. */
function spent(dir: string, costUsd: number) {
  const line = {
    at: "2026-11-30T09:00:00Z",
    provider: "anthropic",
    model: "claude-test",
    runId: "earlier",
    inputTokens: 1,
    outputTokens: 1,
    costUsd,
  };
  appendFileSync(join(dir, "spend.jsonl"), `${JSON.stringify(line)}\n`);
}

describe("the spend cap", () => {
  it("is $40, in code", () => {
    expect(SPEND_CAP_USD).toBe(40);
  });

  it("prices a call's worst case from its body's bytes and its output bound", () => {
    const budget = testBudget(temp());
    const worst = budget.worstCase(bound);
    expect(worst.inputTokens).toBe(inputTokenBound(10_000));
    expect(worst.inputTokens).toBe(28_192);
    expect(worst.outputTokens).toBe(2_000);
    expect(worst.costUsd).toBeCloseTo((28_192 * 4 + 2_000 * 20) / 1e6, 10);
  });

  it("allows a call whose worst case fits, and refuses one that could pass the cap", () => {
    const dir = temp();
    const budget = testBudget(dir);
    const worst = budget.worstCase(bound).costUsd;
    spent(dir, SPEND_CAP_USD - worst);
    expect(budget.allow(bound)).toBeCloseTo(worst, 10);
    spent(dir, 0.0001);
    expect(() => budget.allow(bound)).toThrow(SpendCapError);
    expect(() => budget.allow(bound)).toThrow(/^spend cap: /);
  });

  it("refuses before the request is sent: fetch is never called", async () => {
    const dir = temp();
    spent(dir, SPEND_CAP_USD - 0.01);
    const entry = evalContract("expense_split");
    const [input] = readInputs(entry);
    const fake = scriptedFetch("anthropic", [{ text: "never sent" }]);
    const fulfiller = anthropicFulfiller(TEST_MODELS.anthropic, testDeps(fake, testBudget(dir)));
    const loop = createLoop({
      ledger: new MemoryLedger(),
      contracts: [entry.contract],
      now: () => "2026-12-01T09:00:00Z",
      newRunId: () => "run-1",
    });
    const error = await run(entry.contract, input?.input, fulfiller, { api: loop }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(RunAttemptError);
    expect((error as RunAttemptError).cause).toBeInstanceOf(SpendCapError);
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses a model with no price, before anything is sent", async () => {
    const dir = temp();
    const entry = evalContract("expense_split");
    const [input] = readInputs(entry);
    const fake = scriptedFetch("anthropic", [{ text: "never sent" }]);
    const unpriced = { ...TEST_MODELS.anthropic, model: "claude-unpriced" };
    const fulfiller = anthropicFulfiller(unpriced, testDeps(fake, testBudget(dir)));
    const loop = createLoop({
      ledger: new MemoryLedger(),
      contracts: [entry.contract],
      now: () => "2026-12-01T09:00:00Z",
      newRunId: () => "run-1",
    });
    const error = await run(entry.contract, input?.input, fulfiller, { api: loop }).catch(
      (caught: unknown) => caught,
    );
    expect((error as RunAttemptError).cause).toBeInstanceOf(UnpricedModelError);
    expect(((error as RunAttemptError).cause as UnpricedModelError).key).toBe(
      "anthropic/claude-unpriced",
    );
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses every call once one costs more than its worst case, since the bound was wrong", () => {
    const budget = testBudget(temp());
    const allowed = budget.allow(bound);
    budget.record({
      provider: "anthropic",
      model: "claude-test",
      runId: "run-1",
      inputTokens: 1_000_000,
      outputTokens: 0,
      allowedUsd: allowed,
    });
    expect(() => budget.allow(bound)).toThrow(/more than its worst case/);
  });

  it("refuses to spend at all when the log has a line it can't read", () => {
    const dir = temp();
    spent(dir, 1);
    appendFileSync(join(dir, "spend.jsonl"), "not json\n");
    expect(() => testBudget(dir).allow(bound)).toThrow(/:2: not JSON; nothing is spent/);
    writeFileSync(join(dir, "spend.jsonl"), `${JSON.stringify({ costUsd: 1 })}\n`);
    expect(() => testBudget(dir).allow(bound)).toThrow(/:1: not a spend line/);
  });
});

describe("the spend log", () => {
  it("appends one line per call, priced at list prices, that another budget reads back", () => {
    const dir = temp();
    const budget = testBudget(dir);
    budget.record({
      provider: "anthropic",
      model: "claude-test",
      runId: "run-1",
      inputTokens: 1_000,
      outputTokens: 100,
    });
    budget.record({
      provider: "openai",
      model: "gpt-test",
      runId: "run-2",
      inputTokens: 2_000,
      outputTokens: 200,
    });
    const text = readFileSync(join(dir, "spend.jsonl"), "utf8");
    const lines = text
      .trimEnd()
      .split("\n")
      .map((line) => spendLineSchema.parse(JSON.parse(line)));
    expect(lines).toEqual([
      {
        at: "2026-12-01T09:00:00Z",
        provider: "anthropic",
        model: "claude-test",
        runId: "run-1",
        inputTokens: 1_000,
        outputTokens: 100,
        costUsd: costOf(TEST_PRICES.models["anthropic/claude-test"] ?? never(), {
          input: 1_000,
          output: 100,
        }),
      },
      {
        at: "2026-12-01T09:00:00Z",
        provider: "openai",
        model: "gpt-test",
        runId: "run-2",
        inputTokens: 2_000,
        outputTokens: 200,
        costUsd: (2_000 * 2 + 200 * 10) / 1e6,
      },
    ]);
    const again = new Budget({
      log: join(dir, "spend.jsonl"),
      prices: () => TEST_PRICES,
      now: () => "",
    });
    const [first, second] = lines;
    expect(again.spent()).toBeCloseTo((first?.costUsd ?? 0) + (second?.costUsd ?? 0), 12);
    expect(budget.ofRun("run-1")).toEqual({
      inputTokens: 1_000,
      outputTokens: 100,
      costUsd: first?.costUsd,
    });
  });
});

describe("the price table", () => {
  it("reads the committed table, and the fixture prices every tier's model", () => {
    expect(() => readPrices()).not.toThrow();
    const fixture = readPrices(new URL("./fixtures/prices.json", import.meta.url));
    expect(Object.keys(fixture.models).sort()).toEqual([
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-sonnet-5-5",
      "google/gemini-4-hydrogen",
      "google/gemini-4-neon",
      "openai/gpt-6-luna",
      "openai/gpt-6.2-sol",
    ]);
  });

  it("refuses a table whose keys aren't provider/model", () => {
    const dir = temp();
    const path = join(dir, "prices.json");
    writeFileSync(
      path,
      JSON.stringify({ models: { "claude-test": TEST_PRICES.models["anthropic/claude-test"] } }),
    );
    expect(() => readPrices(path)).toThrow(/prices\.json/);
  });
});

function never(): never {
  throw new Error("missing");
}
