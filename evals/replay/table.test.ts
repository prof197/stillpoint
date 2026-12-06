import { describe, expect, it } from "vitest";
import type { RunResult } from "../agent/results.ts";
import { NO_RUNS, renderTable, TABLE_END, TABLE_START, tableIn, withTable } from "./table.ts";

type Cell = Extract<RunResult["outcome"], { kind: "scored" }>["cell"];

function result(
  contract: string,
  provider: RunResult["provider"],
  model: string,
  costUsd: number,
  cell?: Cell,
): RunResult {
  return {
    runId: `run-${contract}-${model}-${cell ?? "unfinished"}`,
    contract,
    population: `${contract}@1`,
    provider,
    model,
    inputId: "input-001",
    right: {},
    outcome:
      cell === undefined
        ? { kind: "unfinished", reason: "The spend cap was reached." }
        : {
            kind: "scored",
            reviewSeq: 5,
            cell,
            wrongFields: [],
            unscored: [],
            objections: [],
            missing: [],
          },
    tokens: { input: 1000, output: 200 },
    costUsd,
  };
}

describe("renderTable", () => {
  it("says so when no runs are recorded", () => {
    expect(renderTable([])).toBe(NO_RUNS);
  });

  it("gives a row per contract and provider, wrong but valid first, a total and the cost", () => {
    const table = renderTable([
      result("expense_split", "anthropic", "model-a", 0.25, "good"),
      result("expense_split", "anthropic", "model-a", 0.25, "wrong_but_valid"),
      result("expense_split", "openai", "model-b", 0.5, "false_alarm"),
      result("expense_split", "openai", "model-b", 0.5, "caught"),
      result("expense_split", "openai", "model-b", 0.1),
    ]);
    expect(table).toBe(
      [
        "| Contract      | Provider  | Model   | Wrong but valid | Caught | False alarm | Good | Unfinished | Runs | Cost (USD) |",
        "| ------------- | --------- | ------- | --------------: | -----: | ----------: | ---: | ---------: | ---: | ---------: |",
        "| expense_split | anthropic | model-a |               1 |      0 |           0 |    1 |          0 |    2 |       0.50 |",
        "| expense_split | openai    | model-b |               0 |      1 |           1 |    0 |          1 |    3 |       1.10 |",
        "| **Total**     |           |         |               1 |      1 |           1 |    1 |          1 |    5 |       1.60 |",
        "",
        "The full run, 5 runs, cost $1.60 at the list prices it used.",
      ].join("\n"),
    );
  });

  it("names every model a provider ran, orders rows by contract and provider, and sums cost exactly", () => {
    const table = renderTable([
      result("zeta_contract", "openai", "model-b", 0.1),
      result("alpha_contract", "openai", "model-d", 0.2),
      result("alpha_contract", "anthropic", "model-a", 0.1),
      result("alpha_contract", "openai", "model-c", 0.005),
    ]);
    expect(
      table
        .split("\n")
        .slice(2, 6)
        .map((line) => line.split("|").map((cell) => cell.trim()))
        .map((cells) => [cells[1], cells[2], cells[3], cells[10]]),
    ).toEqual([
      ["alpha_contract", "anthropic", "model-a", "0.10"],
      ["alpha_contract", "openai", "model-c, model-d", "0.21"],
      ["zeta_contract", "openai", "model-b", "0.10"],
      ["**Total**", "", "", "0.41"],
    ]);
    expect(table).toMatch(/The full run, 4 runs, cost \$0\.41/);
  });
});

describe("README's block", () => {
  const readme = `# Title\n\nBefore.\n\n${TABLE_START}\n${NO_RUNS}\n${TABLE_END}\n\nAfter.\n`;

  it("reads the text between the markers", () => {
    expect(tableIn(readme)).toBe(NO_RUNS);
  });

  it("replaces only the text between the markers", () => {
    const next = withTable(readme, "| a |\n| - |");
    expect(next).toBe(
      `# Title\n\nBefore.\n\n${TABLE_START}\n| a |\n| - |\n${TABLE_END}\n\nAfter.\n`,
    );
    expect(tableIn(next)).toBe("| a |\n| - |");
  });

  it("refuses a README without exactly one pair of markers", () => {
    expect(() => tableIn("# Title\n")).toThrow(/needs one/);
    expect(() => tableIn(`${TABLE_END}\n${TABLE_START}\n`)).toThrow(/needs one/);
    expect(() => tableIn(`${readme}${TABLE_START}\n`)).toThrow(/needs one/);
  });
});
