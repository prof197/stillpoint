import { describe, expect, it } from "vitest";
import type { RunResult } from "../agent/results.ts";
import {
  NO_RUNS,
  renderTable,
  splitTable,
  TABLE_END,
  TABLE_START,
  tableIn,
  withTable,
} from "./table.ts";

type Cell = Extract<RunResult["outcome"], { kind: "scored" }>["cell"];

/** One result: scored in `outcome`'s cell, or unfinished for the reason `outcome` gives. */
function result(
  contract: string,
  provider: RunResult["provider"],
  model: string,
  costUsd: number,
  outcome: Cell | { readonly reason: string } = { reason: "spend cap reached" },
  { inputId = "input-001", unscored = [] as string[], unscoredChecks = [] as string[] } = {},
): RunResult {
  return {
    runId: `run-${contract}-${model}-${inputId}`,
    contract,
    population: `${contract}@1`,
    provider,
    model,
    inputId,
    right: { totalCents: 0 },
    outcome:
      typeof outcome === "object"
        ? { kind: "unfinished", reason: outcome.reason }
        : {
            kind: "scored",
            reviewSeq: 5,
            cell: outcome,
            wrongFields: [],
            unscored,
            objections: outcome === "false_alarm" ? [{ checkId: "a_flag", path: ["total"] }] : [],
            unscoredObjections: unscoredChecks.map((checkId) => ({ checkId, path: ["free"] })),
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

  it("gives a row per contract and provider, unflagged output requiring correction first, then unscored fields, unfinished runs and the cost", () => {
    const table = renderTable([
      result("expense_split", "anthropic", "model-a", 0.25, "good", { inputId: "trip-001" }),
      result("expense_split", "anthropic", "model-a", 0.25, "wrong_but_valid", {
        inputId: "trip-002",
      }),
      result("expense_split", "openai", "model-b", 0.5, "false_alarm", { inputId: "trip-001" }),
      result("expense_split", "openai", "model-b", 0.5, "caught", { inputId: "trip-002" }),
      result("expense_split", "openai", "model-b", 0.1, undefined, { inputId: "trip-003" }),
      result("meeting_action_items", "openai", "model-b", 0.3, "good", {
        unscored: ["items.quote", "items.task"],
      }),
    ]);
    expect(table).toBe(
      [
        "| Contract             | Provider  | Model   | Unflagged output requiring correction | Caught | False alarm | Good | Nothing scored | Unfinished | Runs | Cost (USD) |",
        "| -------------------- | --------- | ------- | ------------------------------------: | -----: | ----------: | ---: | -------------: | ---------: | ---: | ---------: |",
        "| expense_split        | anthropic | model-a |                                     1 |      0 |           0 |    1 |              0 |          0 |    2 |       0.50 |",
        "| expense_split        | openai    | model-b |                                     0 |      1 |           1 |    0 |              0 |          1 |    3 |       1.10 |",
        "| meeting_action_items | openai    | model-b |                                     0 |      0 |           0 |    1 |              0 |          0 |    1 |       0.30 |",
        "| **Total**            |           |         |                                     1 |      1 |           1 |    2 |              0 |          1 |    6 |       1.90 |",
        "",
        "Unscored fields have no right value to compare, so they count neither as right nor as wrong:",
        "",
        "- `expense_split`: none",
        "- `meeting_action_items`: `items.quote`, `items.task`",
        "",
        "Blockers and flags that fired only at unscored fields, which stay out of the cells, by contract:",
        "",
        "- `expense_split`: none",
        "- `meeting_action_items`: none",
        "",
        "The blockers and flags behind the false alarms, each counted once per run it objected to:",
        "",
        "- `expense_split`: 1 run (a_flag ×1)",
        "",
        "Unfinished runs, by provider and reason:",
        "",
        "- openai: 1 unfinished (spend cap reached ×1)",
        "",
        "A full run, 6 runs, cost $1.90 at the list prices it used, under the $40.00 spend cap.",
      ].join("\n"),
    );
  });

  it("lists the union of a contract's unscored fields, and says when nothing was scored", () => {
    const table = renderTable([
      result("donor_thank_you", "openai", "model-b", 0, "good", { unscored: ["letter"] }),
      result("donor_thank_you", "anthropic", "model-a", 0, "caught", {
        unscored: ["letter", "greeting"],
      }),
      result("invoice_from_po", "openai", "model-b", 0),
    ]);
    expect(table).toContain(
      "- `donor_thank_you`: `greeting`, `letter`\n- `invoice_from_po`: no scored runs yet",
    );
  });

  it("counts the blockers and flags that fired only at unscored fields, by contract and check", () => {
    const table = renderTable([
      result("expense_split", "openai", "model-b", 0, "good", {
        unscoredChecks: ["derived_has_citation", "few_transfers"],
      }),
      result("expense_split", "anthropic", "model-a", 0, "good", {
        unscoredChecks: ["derived_has_citation"],
      }),
      result("invoice_from_po", "openai", "model-b", 0),
    ]);
    expect(table).toContain(
      "- `expense_split`: 3 (derived_has_citation ×2; few_transfers ×1)\n" +
        "- `invoice_from_po`: no scored runs yet",
    );
  });

  it("counts a provider error the harness retried as finished once the retry is scored", () => {
    const error = { reason: "provider error: HTTP 500" };
    const table = renderTable([
      result("expense_split", "openai", "model-b", 0.1, error, { inputId: "trip-001" }),
      result("expense_split", "openai", "model-b", 0.25, "good", { inputId: "trip-001" }),
      result("expense_split", "anthropic", "model-a", 0.1, error, { inputId: "trip-001" }),
    ]);
    expect(rowsOf(table)).toEqual([
      ["expense_split", "anthropic", "0", "1", "1", "0.10"],
      ["expense_split", "openai", "1", "0", "1", "0.35"],
      ["**Total**", "", "1", "1", "2", "0.45"],
    ]);
    expect(table).toContain(
      "- anthropic: 1 unfinished (provider error: HTTP 500 ×1)\n" +
        "- openai: none unfinished; 1 finished on a later attempt (provider error: HTTP 500 ×1)",
    );
    expect(table).toContain("A full run, 2 runs in 3 attempts, cost $0.45");
  });

  it("counts an input every attempt failed once, with every attempt's reason, most frequent first", () => {
    const table = renderTable([
      result("expense_split", "openai", "model-b", 0.1, { reason: "provider error: HTTP 500" }),
      result("expense_split", "openai", "model-b", 0.1, { reason: "spend cap reached" }),
      result(
        "expense_split",
        "openai",
        "model-b",
        0.1,
        { reason: "spend cap reached" },
        {
          inputId: "input-002",
        },
      ),
    ]);
    expect(rowsOf(table)[0]).toEqual(["expense_split", "openai", "0", "2", "2", "0.30"]);
    expect(table).toContain(
      "- openai: 2 unfinished, after 3 attempts (spend cap reached ×2; provider error: HTTP 500 ×1)",
    );
  });

  it("lists withdrawn labels on their own, with the reason, not as unscored fields", () => {
    const reason = "The input doesn't say which lines are ready to bill.";
    const withdraw = (r: RunResult): RunResult => ({
      ...r,
      withdrawn: { fields: ["lines"], reason },
    });
    const table = renderTable([
      withdraw(
        result("invoice_from_po", "openai", "model-b", 0, "good", {
          inputId: "job-007-first",
          unscored: ["lines"],
        }),
      ),
      withdraw(
        result(
          "invoice_from_po",
          "anthropic",
          "model-a",
          0,
          { reason: "spend cap reached" },
          { inputId: "job-001-first" },
        ),
      ),
      result("invoice_from_po", "openai", "model-b", 0, "good", { inputId: "job-005-closing" }),
    ]);
    expect(table).toContain("- `invoice_from_po`: none\n");
    expect(table).toContain(
      "Labels withdrawn after the run, so those fields are unscored on those runs:\n\n" +
        `- \`invoice_from_po\`: \`lines\` on 2 runs of job-001-first, job-007-first. ${reason}`,
    );
  });

  it("gives a contract run at two versions a row per version, and keeps their attempts apart", () => {
    const at = (version: number, r: RunResult): RunResult => ({
      ...r,
      population: `${r.contract}@${version} fulfiller=bot@1`,
    });
    const table = renderTable([
      at(1, result("invoice_from_po", "google", "model-c", 0, { reason: "provider error: 402" })),
      at(2, result("invoice_from_po", "google", "model-c", 0.1, "good")),
      result("expense_split", "google", "model-c", 0.1, "good"),
    ]);
    const rows = table.split("\n").slice(2, 5);
    expect(rows[0]).toMatch(/^\| expense_split +\| google/);
    expect(rows[1]).toMatch(
      /^\| invoice_from_po@1 \| google +\| model-c \| +0 \| +0 \| +0 \| +0 \| +0 \| +1 \|/,
    );
    expect(rows[2]).toMatch(
      /^\| invoice_from_po@2 \| google +\| model-c \| +0 \| +0 \| +0 \| +1 \| +0 \| +0 \|/,
    );
    expect(table).toContain("- google: 1 unfinished (provider error: 402 ×1)");
    expect(table).toContain(
      "A full run of each contract's latest version, 2 runs, cost $0.20 at the list prices it used, under the $40.00 spend cap. With the 1 run of earlier versions, the table's 3 runs cost $0.20.",
    );
  });

  it("counts a scored run with no field left to score apart from the four cells", () => {
    const empty = { ...result("invoice_from_po", "openai", "model-b", 0, "good"), right: {} };
    const table = renderTable([
      empty,
      result("invoice_from_po", "openai", "model-b", 0, "good", { inputId: "job-002" }),
    ]);
    expect(rowsOf(table)[0]).toEqual(["invoice_from_po", "openai", "1", "0", "2", "0.00"]);
    expect(table.split("\n")[2]).toMatch(/\| +1 \| +1 \| +0 \| +2 \| +0\.00 \|$/);
  });

  it("lists the checks behind each contract's false alarms, once per run", () => {
    const alarm = (inputId: string, checkIds: string[]): RunResult => {
      const r = result("invoice_from_po", "openai", "model-b", 0, "false_alarm", { inputId });
      if (r.outcome.kind !== "scored") throw new Error("scored");
      const objections = checkIds.map((checkId) => ({ checkId, path: ["lines"] }));
      return { ...r, outcome: { ...r.outcome, objections } };
    };
    const table = renderTable([
      alarm("job-001", ["closing_leaves_po_unbilled", "closing_leaves_po_unbilled"]),
      alarm("job-006", ["closing_leaves_po_unbilled", "derived_has_citation"]),
      result("expense_split", "openai", "model-b", 0, "good"),
    ]);
    expect(table).toContain(
      "The blockers and flags behind the false alarms, each counted once per run it objected to:\n\n" +
        "- `invoice_from_po`: 2 runs (closing_leaves_po_unbilled ×2; derived_has_citation ×1)\n",
    );
    expect(renderTable([result("expense_split", "openai", "model-b", 0, "good")])).not.toContain(
      "behind the false alarms",
    );
  });

  it("collapses the stray spaces a provider's message may carry", () => {
    const table = renderTable([
      result("expense_split", "google", "model-c", 0, {
        reason: "provider error: credit  ran out. ",
      }),
    ]);
    expect(table).toContain("- google: 1 unfinished (provider error: credit ran out. ×1)");
  });

  it("names a provider's status, not its message, and a refused payment as a billing refusal", () => {
    const table = renderTable([
      result("expense_split", "google", "model-c", 0, {
        reason:
          "provider error: google: HTTP 402: RESOURCE_EXHAUSTED: Your prepayment credits are depleted. Learn more at https://example.invalid/billing.",
      }),
      result(
        "expense_split",
        "google",
        "model-c",
        0,
        {
          reason:
            "provider error: google: HTTP 503: UNAVAILABLE: Try again later.; retried as run-002",
        },
        { inputId: "input-002" },
      ),
    ]);
    expect(table).toContain(
      "- google: 2 unfinished (provider error: google: HTTP 402: RESOURCE_EXHAUSTED, a billing refusal: the account's credit had run out ×1; provider error: google: HTTP 503: UNAVAILABLE; retried as run-002 ×1)",
    );
    expect(table).not.toContain("prepayment");
  });

  it("says when no run was left unfinished", () => {
    expect(renderTable([result("expense_split", "openai", "model-b", 0.1, "good")])).toContain(
      "\n\nNo run was left unfinished.\n\n",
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
        .map((cells) => [cells[1], cells[2], cells[3], cells[11]]),
    ).toEqual([
      ["alpha_contract", "anthropic", "model-a", "0.10"],
      ["alpha_contract", "openai", "model-c, model-d", "0.21"],
      ["zeta_contract", "openai", "model-b", "0.10"],
      ["**Total**", "", "", "0.41"],
    ]);
    expect(table).toMatch(/A full run, 4 runs, cost \$0\.41/);
  });
});

describe("splitTable", () => {
  it("keeps the table with the cost of a full run, and the notes between them apart", () => {
    expect(splitTable("| t |\n\nnote one\n\n- a\n\nA full run cost $1.")).toEqual({
      table: "| t |\n\nA full run cost $1.",
      notes: "note one\n\n- a",
    });
  });

  it("leaves a block with no notes whole", () => {
    expect(splitTable(NO_RUNS)).toEqual({ table: NO_RUNS, notes: "" });
  });
});

describe("the table's block", () => {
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

  it("refuses a file without exactly one pair of markers", () => {
    expect(() => tableIn("# Title\n")).toThrow(/needs one/);
    expect(() => tableIn(`${TABLE_END}\n${TABLE_START}\n`)).toThrow(/needs one/);
    expect(() => tableIn(`${readme}${TABLE_START}\n`)).toThrow(/needs one/);
  });
});

/** Each body row of the table as contract, provider, good, unfinished, runs and cost. */
function rowsOf(table: string): string[][] {
  return (table.split("\n\n")[0] ?? "")
    .split("\n")
    .slice(2)
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .map((cells) => [1, 2, 7, 9, 10, 11].map((i) => cells[i] ?? ""));
}
