import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { judgmentRequest } from "stillpoint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contract } from "../judgment/toy-contract.ts";
import { Budget } from "./budget.ts";
import { budgetedSource } from "./judgment.ts";
import { LIVE_JUDGMENT } from "./main.ts";
import { readPrices } from "./prices.ts";

const AT = "2026-06-01T09:00:00.000Z";
const FAKE_KEY = "test-key-not-real";

const request = judgmentRequest(
  contract,
  {
    values: { donorName: "Sample Donor", note: "Thank you, Sample Donor." },
    citations: { note: [{ source: "s1" }] },
  },
  { sources: [{ id: "s1", kind: "supplied", content: "Notes on the gift." }] },
);

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function budgetAt(spentUsd: number): { budget: Budget; log: string } {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-judgment-"));
  dirs.push(dir);
  const log = join(dir, "spend.jsonl");
  if (spentUsd > 0) {
    const line = {
      at: AT,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      runId: "run-earlier",
      inputTokens: 1,
      outputTokens: 1,
      costUsd: spentUsd,
    };
    writeFileSync(log, `${JSON.stringify(line)}\n`);
  }
  return { budget: new Budget({ log, prices: readPrices, now: () => AT }), log };
}

describe("the harness's live judgment", () => {
  it("holds each call to the agents' spend cap, sending nothing that could pass it", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", FAKE_KEY);
    const { budget, log } = budgetAt(39.999);
    // Global fetch fails any test that reaches the network, so a refusal here proves none was made.
    const reply = await LIVE_JUDGMENT(budget)(request);
    expect(reply).toMatchObject({ ok: false, costUsd: 0 });
    expect(reply.ok ? "" : reply.error).toMatch(/^The call was held back: .*cap/);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("logs what each call cost under its request's key", async () => {
    const { budget, log } = budgetAt(0);
    const sent: string[] = [];
    const fetch = (async (input: string | URL | Request) => {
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
    }) as typeof globalThis.fetch;
    const source = budgetedSource(budget, { fetch, env: { ANTHROPIC_API_KEY: FAKE_KEY } });
    const reply = await source(request);
    expect(reply).toMatchObject({ ok: true, answers: { warm: true, register: "plain" } });
    expect(sent).toHaveLength(1);
    const lines = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => [line.runId, line.model])).toEqual([
      [`judgment-${request.key.slice(0, 16)}`, "claude-sonnet-5-5"],
    ]);
    expect(lines[0].costUsd).toBe(reply.costUsd);
  });
});
