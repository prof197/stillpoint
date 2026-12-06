import type { RunResult } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";

export const TABLE_START = "<!-- agent-evals:start -->";
export const TABLE_END = "<!-- agent-evals:end -->";
export const NO_RUNS = "_No agent-eval runs recorded yet._";

const CELLS = ["wrong_but_valid", "caught", "false_alarm", "good"] as const;

interface Row {
  readonly contract: string;
  readonly provider: string;
  readonly models: Set<string>;
  readonly cells: Record<(typeof CELLS)[number] | "unfinished", number>;
  runs: number;
  /** In millionths of a dollar, so summing many small costs doesn't gather float error. */
  micros: number;
}

/**
 * README's agent-eval results table: one row per contract and provider, wrong but valid first,
 * since it's the cell the checks can't tell from right, then a total and the cost of the run.
 * Built from rescored results, so the table always says what the committed ledgers say under
 * the current checks.
 */
export function renderTable(results: readonly RunResult[]): string {
  if (results.length === 0) return NO_RUNS;
  const rows = new Map<string, Row>();
  const total: Row = emptyRow("**Total**", "");
  for (const result of results) {
    const key = JSON.stringify([result.contract, result.provider]);
    let row = rows.get(key);
    if (row === undefined) {
      row = emptyRow(result.contract, result.provider);
      rows.set(key, row);
    }
    for (const into of [row, total]) {
      into.models.add(result.model);
      into.cells[result.outcome.kind === "scored" ? result.outcome.cell : "unfinished"] += 1;
      into.runs += 1;
      into.micros += Math.round(result.costUsd * 1_000_000);
    }
  }
  const sorted = [...rows.values()].sort(
    (a, b) => byCodePoint(a.contract, b.contract) || byCodePoint(a.provider, b.provider),
  );
  const cellsOf = (row: Row, model: string) => [
    row.contract,
    row.provider,
    model,
    ...[...CELLS, "unfinished" as const].map((cell) => String(row.cells[cell])),
    String(row.runs),
    dollars(row.micros),
  ];
  const table = markdownTable(
    [
      "Contract",
      "Provider",
      "Model",
      "Wrong but valid",
      "Caught",
      "False alarm",
      "Good",
      "Unfinished",
      "Runs",
      "Cost (USD)",
    ],
    [
      ...sorted.map((row) => cellsOf(row, [...row.models].sort(byCodePoint).join(", "))),
      cellsOf(total, ""),
    ],
    3,
  );
  const runs = total.runs === 1 ? "1 run" : `${total.runs} runs`;
  return `${table}\n\nThe full run, ${runs}, cost $${dollars(total.micros)} at the list prices it used.`;
}

function emptyRow(contract: string, provider: string): Row {
  return {
    contract,
    provider,
    models: new Set(),
    cells: { wrong_but_valid: 0, caught: 0, false_alarm: 0, good: 0, unfinished: 0 },
    runs: 0,
    micros: 0,
  };
}

/** Rounded half up from whole millionths: toFixed on the float would round 0.205 down. */
function dollars(micros: number): string {
  const cents = Math.round(micros / 10_000);
  return `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** Padded as a Markdown formatter lays it out; columns from `firstNumber` on align right. */
function markdownTable(header: string[], rows: string[][], firstNumber: number): string {
  const widths = header.map((title, i) =>
    Math.max(3, title.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const line = (cells: readonly string[]) =>
    `| ${widths
      .map((width, i) => {
        const cell = cells[i] ?? "";
        return i >= firstNumber ? cell.padStart(width) : cell.padEnd(width);
      })
      .join(" | ")} |`;
  const rule = `| ${widths
    .map((width, i) => (i >= firstNumber ? `${"-".repeat(width - 1)}:` : "-".repeat(width)))
    .join(" | ")} |`;
  return [line(header), rule, ...rows.map(line)].join("\n");
}

/** The text between README's markers, without the line breaks that set it off. */
export function tableIn(readme: string): string {
  return splitAtMarkers(readme).inner.replace(/^\n/, "").replace(/\n$/, "");
}

/** README with the text between its markers replaced by `table`. */
export function withTable(readme: string, table: string): string {
  const { before, after } = splitAtMarkers(readme);
  return `${before}${TABLE_START}\n${table}\n${TABLE_END}${after}`;
}

function splitAtMarkers(readme: string): { before: string; inner: string; after: string } {
  const [start, end] = [readme.indexOf(TABLE_START), readme.indexOf(TABLE_END)];
  const once = (marker: string, at: number) => readme.indexOf(marker, at + 1) === -1;
  if (start === -1 || end < start || !once(TABLE_START, start) || !once(TABLE_END, end)) {
    throw new Error(`README needs one ${TABLE_START} followed by one ${TABLE_END}`);
  }
  return {
    before: readme.slice(0, start),
    inner: readme.slice(start + TABLE_START.length, end),
    after: readme.slice(end + TABLE_END.length),
  };
}
