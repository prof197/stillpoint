import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inputTokenBound } from "./budget.ts";
import { evalContract, readInputs } from "./contracts.ts";
import { JUDGMENT_OUTPUT, judgmentRequestBytes } from "./dry-run.ts";
import { readModels } from "./fulfillers.ts";
import { LIVE_JUDGMENT, main } from "./main.ts";
import { costOf, readPrices } from "./prices.ts";

const FIXTURE_PRICES = fileURLToPath(new URL("./fixtures/prices.json", import.meta.url));
// Stands in for the committed table, which main fills, so these tests don't depend on it.
const NO_PRICES = fileURLToPath(new URL("./fixtures/no-prices.json", import.meta.url));
const KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY"];

afterEach(() => {
  vi.unstubAllEnvs();
});

async function cli(...argv: string[]) {
  const lines: string[] = [];
  const code = await main(argv, (line) => lines.push(line), NO_PRICES);
  return { code, output: lines.join("\n") };
}

describe("models.json", () => {
  it("names a mid and a cheap model for each provider", () => {
    const models = readModels();
    expect(
      Object.fromEntries(
        Object.entries(models).map(([tier, providers]) => [
          tier,
          Object.fromEntries(
            Object.entries(providers).map(([name, config]) => [name, config.model]),
          ),
        ]),
      ),
    ).toEqual({
      mid: { anthropic: "claude-sonnet-5-5", openai: "gpt-6.2-sol", google: "gemini-4-neon" },
      cheap: { anthropic: "claude-haiku-5-5", openai: "gpt-6-luna", google: "gemini-4-hydrogen" },
    });
  });
});

describe("--dry-run", () => {
  it("prices both tiers for every provider and contract, with no key and no network", async () => {
    for (const key of KEYS) vi.stubEnv(key, "");
    const { code, output } = await cli("--dry-run", "--prices", FIXTURE_PRICES);
    expect(code).toBe(0);
    expect(output).toContain("nothing is sent and no key is read");
    const rows = output.split("\n").filter((line) => /^(mid|cheap) /.test(line));
    expect(rows).toHaveLength(2 * 3 * 4);
    expect(output).toMatch(
      /^Total, mid tier: 120 runs, expected \$\d+\.\d\d, worst case \$\d+\.\d\d\.$/m,
    );
    expect(output).toMatch(
      /^Total, cheap tier: 120 runs, expected \$\d+\.\d\d, worst case \$\d+\.\d\d\.$/m,
    );
    expect(output).toMatch(
      /^Budget: \$\d+\.\d{4} spent of the \$40\.00 cap, \$\d+\.\d{4} remaining\.$/m,
    );
    expect(output).toContain("Expected cost assumes");
    expect(output).toContain("Worst case assumes");
  });

  it("bounds a run by its turns, three attempts, the largest body and the output bound", async () => {
    const { output } = await cli("--dry-run", "--prices", FIXTURE_PRICES, "--tier", "mid");
    const models = readModels();
    const config = models.mid.anthropic;
    const price = readPrices(FIXTURE_PRICES).models["anthropic/claude-sonnet-5-5"];
    if (price === undefined) throw new Error("The fixture has no price");
    const perCall = costOf(price, {
      input: inputTokenBound(config.maxRequestBytes),
      output: config.maxTokens,
    });
    const worstPerRun = `$${(perCall * config.maxTurns * 3).toFixed(2)}`;
    const row = output
      .split("\n")
      .find((line) => line.includes("claude-sonnet-5-5  expense_split"));
    expect(row).toContain(worstPerRun);
    expect(output).not.toMatch(/^cheap /m);
  });

  it("says which models have no price, which --live refuses", async () => {
    const { code, output } = await cli("--dry-run", "--providers", "google", "--tier", "cheap");
    expect(code).toBe(0);
    expect(output).toContain("no price");
    expect(output).toContain("No price for google/gemini-4-hydrogen: --live refuses it");
  });

  it("refuses a contract or tier it doesn't know", async () => {
    expect((await cli("--dry-run", "--contracts", "nope")).code).toBe(2);
    expect((await cli("--dry-run", "--tier", "premium")).code).toBe(2);
  });

  it("prices only the inputs named, refusing one the chosen contracts don't have", async () => {
    const args = ["--dry-run", "--prices", FIXTURE_PRICES, "--tier", "cheap"];
    const { output } = await cli(...args, "--contracts", "expense_split", "--inputs", "trip-001");
    const rows = output.split("\n").filter((line) => line.startsWith("cheap "));
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row).toMatch(/expense_split +1 /);
    const wrong = await cli(...args, "--contracts", "expense_split", "--inputs", "mtg-001");
    expect(wrong).toEqual({ code: 2, output: 'No input "mtg-001" in expense_split.' });
  });

  it("prices the judgment's calls on their own lines, beside the agents' cost", async () => {
    const { output } = await cli("--dry-run", "--prices", FIXTURE_PRICES, "--tier", "mid");
    const price = readPrices(FIXTURE_PRICES).models["anthropic/claude-sonnet-5-5"];
    if (price === undefined) throw new Error("The fixture has no price");
    const entry = evalContract("donor_thank_you");
    const bytes = await judgmentRequestBytes(entry, readInputs(entry));
    const expectedPerRun = costOf(price, {
      input: Math.ceil(bytes.typical / 4),
      output: JUDGMENT_OUTPUT.expectedTokens,
    });
    const worstPerRun =
      3 * costOf(price, { input: inputTokenBound(bytes.bound), output: JUDGMENT_OUTPUT.maxTokens });

    // Ten inputs under each of three providers, each run judged at most once per submit.
    const row = output.split("\n").find((line) => line.startsWith("donor_thank_you "));
    expect(row?.split(/ {2,}/)).toEqual([
      "donor_thank_you",
      "anthropic/claude-sonnet-5-5",
      "mid",
      "30",
      "1 to 3",
      `${bytes.typical.toLocaleString("en-US")} B`,
      `$${expectedPerRun.toFixed(4)}`,
      `$${(expectedPerRun * 30).toFixed(2)}`,
      `$${worstPerRun.toFixed(2)}`,
      `$${(worstPerRun * 30).toFixed(2)}`,
    ]);
    expect(output).toMatch(
      new RegExp(
        `^ {2}The agents: expected \\$\\d+\\.\\d\\d, worst case \\$\\d+\\.\\d\\d\\. The judgment: expected \\$${(expectedPerRun * 30).toFixed(2)}, worst case \\$${(worstPerRun * 30).toFixed(2)}\\.$`,
        "m",
      ),
    );
    expect(output).toContain("Judgment assumes, per run of a judged contract");
    expect(output).toContain("donor_thank_you: letter at 2,000 characters");
  });

  it("adds no judgment for contracts without one", async () => {
    const args = ["--dry-run", "--prices", FIXTURE_PRICES, "--tier", "mid"];
    const { output } = await cli(...args, "--contracts", "expense_split,invoice_from_po");
    expect(output).not.toMatch(/judgment/i);
  });

  it("says when a judgment's model has no price", async () => {
    const args = ["--dry-run", "--providers", "google", "--tier", "cheap"];
    const { output } = await cli(...args, "--contracts", "donor_thank_you");
    expect(output).toContain("No price for google/gemini-4-hydrogen: --live refuses it");
    expect(output).toContain("No price for anthropic/claude-sonnet-5-5: --live refuses it");
    expect(output).toMatch(/^Total, cheap tier: 10 runs, expected \$0\.00 for the priced models/m);
  });

  it("keeps --out for live runs", async () => {
    expect(await cli("--dry-run", "--out", "anywhere")).toEqual({
      code: 2,
      output: "--out is for --live only; a dry run writes nothing.",
    });
  });
});

describe("--live", () => {
  it("needs a tier", async () => {
    const { code, output } = await cli("--live");
    expect(code).toBe(2);
    expect(output).toContain("--live needs --tier mid|cheap; nothing was called.");
  });

  it("refuses without the providers' keys, calling nothing", async () => {
    for (const key of KEYS) vi.stubEnv(key, "");
    const { code, output } = await cli("--live", "--tier", "cheap");
    expect(code).toBe(1);
    expect(output).toBe(
      "--live needs ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY in the environment; nothing was called.",
    );
  });

  it("refuses a model prices.json doesn't price, calling nothing", async () => {
    for (const key of KEYS) vi.stubEnv(key, "test-key-0123456789abcdef");
    const { code, output } = await cli("--live", "--tier", "mid", "--providers", "openai");
    expect(code).toBe(1);
    expect(output).toBe("No price for openai/gpt-6.2-sol in prices.json; nothing was called.");
    expect(output).not.toContain("test-key");
  });

  it("refuses a judged contract while no judgment source is wired, calling nothing", async () => {
    expect(LIVE_JUDGMENT).toBeUndefined();
    for (const key of KEYS) vi.stubEnv(key, "test-key-0123456789abcdef");
    const lines: string[] = [];
    const argv = ["--live", "--tier", "mid", "--contracts", "donor_thank_you"];
    const code = await main(argv, (line) => lines.push(line), FIXTURE_PRICES);
    expect(code).toBe(1);
    expect(lines).toEqual([
      "donor_thank_you has a judgment, and the harness has no judgment source to answer it; nothing was called.",
    ]);
  });

  it("takes its prices only from the committed table", async () => {
    const { code } = await cli("--live", "--tier", "mid", "--prices", FIXTURE_PRICES);
    expect(code).toBe(2);
  });
});
