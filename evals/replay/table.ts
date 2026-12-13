import { SPEND_CAP_USD } from "../agent/budget.ts";
import { type RunResult, reportedReason } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";

export const TABLE_START = "<!-- agent-evals:start -->";
export const TABLE_END = "<!-- agent-evals:end -->";
/** Where the table's notes go: outcomes, beside the rest of the record. */
export const NOTES_START = "<!-- agent-evals-notes:start -->";
export const NOTES_END = "<!-- agent-evals-notes:end -->";
export const NO_RUNS = "_No agent-eval runs recorded yet._";

const CELLS = ["wrong_but_valid", "caught", "false_alarm", "good"] as const;

interface Row {
  readonly contract: string;
  readonly provider: string;
  readonly models: Set<string>;
  readonly cells: Record<(typeof CELLS)[number] | "nothing_scored" | "unfinished", number>;
  /** Scored results and inputs still unfinished: what the cells add up to. */
  runs: number;
  /** Every attempt, retries included, since each one was paid for. */
  attempts: number;
  /** In millionths of a dollar, so summing many small costs doesn't gather float error. */
  micros: number;
}

/** One provider's unfinished attempts, by reason. */
interface Unfinished {
  /** Inputs no attempt finished. */
  inputs: number;
  /** The reasons of every attempt at those inputs. */
  readonly still: Map<string, number>;
  /** The reasons of failed attempts whose input another attempt finished. */
  readonly retried: Map<string, number>;
}

/**
 * Outcomes' agent-eval results: a table with one row per contract and provider, runs that passed
 * the checks and were still wrong first, since it's the cell the checks can't tell from right, then a total; each contract's
 * unscored fields, and the blockers and flags that fired only there; what was left unfinished, by provider and reason; and the cost of the run.
 * Built from rescored results, so it always says what the committed ledgers say under the
 * current checks.
 *
 * The harness retries a run once after a provider error and records both attempts, and a later
 * run may complete inputs an earlier one left unfinished. Results of one contract version,
 * provider, model and input are attempts at the same case, so an unfinished attempt counts as
 * unfinished only while no attempt at its input was scored. Failed attempts still count toward
 * the cost, and the run's attempts are given beside its runs.
 */
export function renderTable(results: readonly RunResult[]): string {
  if (results.length === 0) return NO_RUNS;
  const finished = new Set(
    results.filter((result) => result.outcome.kind === "scored").map(attemptsKey),
  );
  const stillUnfinished = new Set<string>();
  const versions = new Map<string, Set<number>>();
  for (const result of results) {
    versions.set(
      result.contract,
      (versions.get(result.contract) ?? new Set()).add(contractVersion(result)),
    );
  }
  // A contract run at more than one version gets a row per version, as `name@version`.
  const labelOf = (result: RunResult) =>
    (versions.get(result.contract)?.size ?? 0) > 1
      ? `${result.contract}@${contractVersion(result)}`
      : result.contract;
  const rows = new Map<string, Row>();
  const unscored = new Map<string, Set<string>>();
  const withdrawn = new Map<string, Withdrawn>();
  const unscoredChecks = new Map<string, Map<string, number>>();
  const falseAlarms = new Map<string, { runs: number; checks: Map<string, number> }>();
  const unfinished = new Map<string, Unfinished>();
  const total: Row = emptyRow("**Total**", "");
  // A full run is one pass over every contract's latest version; runs of earlier versions are
  // the record of rules since replaced, so they're costed apart.
  const latest: Row = emptyRow("", "");
  const isLatest = (result: RunResult) =>
    contractVersion(result) === Math.max(...(versions.get(result.contract) ?? [0]));

  for (const result of results) {
    const key = JSON.stringify([labelOf(result), result.provider]);
    const row = rows.get(key) ?? emptyRow(labelOf(result), result.provider);
    rows.set(key, row);
    const fields = unscored.get(result.contract) ?? new Set();
    unscored.set(result.contract, fields);
    const checks = unscoredChecks.get(result.contract) ?? new Map();
    unscoredChecks.set(result.contract, checks);
    const input = attemptsKey(result);
    const { outcome } = result;
    // Counted once per input, however many attempts at it failed.
    const counts =
      outcome.kind === "scored" || (!finished.has(input) && !stillUnfinished.has(input));
    for (const into of isLatest(result) ? [row, total, latest] : [row, total]) {
      into.models.add(result.model);
      into.attempts += 1;
      into.micros += Math.round(result.costUsd * 1_000_000);
      if (counts) {
        into.cells[
          outcome.kind !== "scored"
            ? "unfinished"
            : nothingScored(result)
              ? "nothing_scored"
              : outcome.cell
        ] += 1;
        into.runs += 1;
      }
    }
    if (result.withdrawn !== undefined) {
      const key = JSON.stringify([
        result.contract,
        result.withdrawn.fields,
        result.withdrawn.reason,
      ]);
      const entry = withdrawn.get(key) ?? {
        ...result.withdrawn,
        contract: result.contract,
        inputs: new Set(),
        runs: 0,
      };
      withdrawn.set(key, entry);
      entry.inputs.add(result.inputId);
      entry.runs += 1;
    }
    if (outcome.kind === "scored") {
      // A withdrawn label is listed on its own, with its reason, rather than as a field no input
      // of the contract can score.
      for (const field of outcome.unscored) {
        if (!result.withdrawn?.fields.includes(field)) fields.add(field);
      }
      for (const { checkId } of outcome.unscoredObjections) bump(checks, checkId);
      if (outcome.cell === "false_alarm" && !nothingScored(result)) {
        const label = labelOf(result);
        const alarms = falseAlarms.get(label) ?? { runs: 0, checks: new Map() };
        falseAlarms.set(label, alarms);
        alarms.runs += 1;
        for (const checkId of new Set(outcome.objections.map((o) => o.checkId))) {
          bump(alarms.checks, checkId);
        }
      }
      continue;
    }
    const byProvider = unfinished.get(result.provider) ?? {
      inputs: 0,
      still: new Map(),
      retried: new Map(),
    };
    unfinished.set(result.provider, byProvider);
    const reason = reportedReason(outcome.reason);
    if (finished.has(input)) bump(byProvider.retried, reason);
    else {
      bump(byProvider.still, reason);
      if (!stillUnfinished.has(input)) byProvider.inputs += 1;
      stillUnfinished.add(input);
    }
  }

  const sorted = [...rows.values()].sort(
    (a, b) => byCodePoint(a.contract, b.contract) || byCodePoint(a.provider, b.provider),
  );
  const cellsOf = (row: Row, model: string) => [
    row.contract,
    row.provider,
    model,
    ...[...CELLS, "nothing_scored" as const, "unfinished" as const].map((cell) =>
      String(row.cells[cell]),
    ),
    String(row.runs),
    dollars(row.micros),
  ];
  const table = markdownTable(
    [
      "Contract",
      "Provider",
      "Model",
      "Unflagged output requiring correction",
      "Caught",
      "False alarm",
      "Good",
      "Nothing scored",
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
  const runsOf = (r: Row) =>
    `${plural(r.runs, "run")}${r.attempts > r.runs ? ` in ${plural(r.attempts, "attempt")}` : ""}`;
  const cap = `under the $${SPEND_CAP_USD.toFixed(2)} spend cap`;
  const earlier = total.runs - latest.runs;
  const cost =
    earlier === 0
      ? `A full run, ${runsOf(total)}, cost $${dollars(total.micros)} at the list prices it used, ${cap}.`
      : `A full run of each contract's latest version, ${runsOf(latest)}, cost $${dollars(latest.micros)} at the list prices it used, ${cap}. With the ${plural(earlier, "run")} of earlier versions, the table's ${runsOf(total)} cost $${dollars(total.micros)}.`;
  return [
    table,
    "Unscored fields have no right value to compare, so they count neither as right nor as wrong:",
    [...unscored]
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([contract, fields]) => `- \`${contract}\`: ${listOf(fields, contract, results)}`)
      .join("\n"),
    ...withdrawnLines(withdrawn),
    "Blockers and flags that fired only at unscored fields, which stay out of the cells, by contract:",
    [...unscoredChecks]
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(([contract, checks]) => `- \`${contract}\`: ${checksOf(checks, contract, results)}`)
      .join("\n"),
    ...falseAlarmLines(falseAlarms),
    unfinishedLines(unfinished),
    cost,
  ].join("\n\n");
}

/** Labels withdrawn after a run, as one entry per contract, fields and reason. */
interface Withdrawn {
  readonly contract: string;
  readonly fields: readonly string[];
  readonly reason: string;
  readonly inputs: Set<string>;
  runs: number;
}

function withdrawnLines(withdrawn: ReadonlyMap<string, Withdrawn>): string[] {
  if (withdrawn.size === 0) return [];
  const lines = [...withdrawn.values()]
    .sort((a, b) => byCodePoint(a.contract, b.contract))
    .map(
      (entry) =>
        `- \`${entry.contract}\`: ${entry.fields.map((field) => `\`${field}\``).join(", ")} on ${plural(entry.runs, "run")} of ${[...entry.inputs].sort(byCodePoint).join(", ")}. ${entry.reason}`,
    );
  return [
    "Labels withdrawn after the run, so those fields are unscored on those runs:",
    lines.join("\n"),
  ];
}

/**
 * A scored run whose right values hold no field, as when every label of its input was
 * withdrawn: nothing in it was right or wrong, so it stays out of the four cells.
 */
export function nothingScored(result: RunResult): boolean {
  return Object.keys(result.right).length === 0;
}

/** Attempts at one case share this key: runs of an input under another version are another case. */
function attemptsKey(result: RunResult): string {
  return JSON.stringify([
    result.contract,
    contractVersion(result),
    result.provider,
    result.model,
    result.inputId,
  ]);
}

/** The contract version a result's population names first, as `name@version`; 0 if none. */
export function contractVersion(result: RunResult): number {
  const match = /^[^\s@]+@(\d+)(?:\s|$)/.exec(result.population);
  return match === null ? 0 : Number(match[1]);
}

function listOf(fields: ReadonlySet<string>, contract: string, results: readonly RunResult[]) {
  if (fields.size > 0) {
    return [...fields]
      .sort(byCodePoint)
      .map((field) => `\`${field}\``)
      .join(", ");
  }
  // With nothing scored, the fields it would leave out aren't known yet.
  const scored = results.some((r) => r.contract === contract && r.outcome.kind === "scored");
  return scored ? "none" : "no scored runs yet";
}

function checksOf(
  checks: ReadonlyMap<string, number>,
  contract: string,
  results: readonly RunResult[],
): string {
  if (!results.some((r) => r.contract === contract && r.outcome.kind === "scored")) {
    return "no scored runs yet";
  }
  const count = [...checks.values()].reduce((sum, n) => sum + n, 0);
  return count === 0 ? "none" : `${count} (${reasons(checks)})`;
}

/** The checks that objected to each right offer, by contract or contract version. */
function falseAlarmLines(
  falseAlarms: ReadonlyMap<string, { runs: number; checks: ReadonlyMap<string, number> }>,
): string[] {
  if (falseAlarms.size === 0) return [];
  return [
    "The blockers and flags behind the false alarms, each counted once per run it objected to:",
    [...falseAlarms]
      .sort(([a], [b]) => byCodePoint(a, b))
      .map(
        ([label, { runs, checks }]) =>
          `- \`${label}\`: ${plural(runs, "run")} (${reasons(checks)})`,
      )
      .join("\n"),
  ];
}

function unfinishedLines(unfinished: ReadonlyMap<string, Unfinished>): string {
  if (unfinished.size === 0) return "No run was left unfinished.";
  const lines = [...unfinished]
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([provider, { inputs, still, retried }]) => {
      const failed = [...still.values()].reduce((sum, n) => sum + n, 0);
      const after = failed > inputs ? `, after ${plural(failed, "attempt")}` : "";
      const left =
        inputs === 0 ? "none unfinished" : `${inputs} unfinished${after} (${reasons(still)})`;
      const count = [...retried.values()].reduce((sum, n) => sum + n, 0);
      return count === 0
        ? `- ${provider}: ${left}`
        : `- ${provider}: ${left}; ${count} finished on a later attempt (${reasons(retried)})`;
    });
  return ["Unfinished runs, by provider and reason:", lines.join("\n")].join("\n\n");
}

/** Most frequent first, then by name: `provider error: HTTP 500 ×2; spend cap ×1`. */
function reasons(counts: ReadonlyMap<string, number>): string {
  return (
    [...counts]
      .sort(([a, x], [b, y]) => y - x || byCodePoint(a, b))
      // A provider's message may carry stray spaces, which a Markdown formatter would collapse.
      .map(([reason, n]) => `${reason.replace(/\s+/g, " ").trim()} ×${n}`)
      .join("; ")
  );
}

function bump(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function emptyRow(contract: string, provider: string): Row {
  return {
    contract,
    provider,
    models: new Set(),
    cells: {
      wrong_but_valid: 0,
      caught: 0,
      false_alarm: 0,
      good: 0,
      nothing_scored: 0,
      unfinished: 0,
    },
    runs: 0,
    attempts: 0,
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

/**
 * The rendered block in two parts, each between its own markers: the table with the cost of a
 * full run, and the notes between them, which explain the cells to someone reading the record.
 */
export function splitTable(block: string): { table: string; notes: string } {
  const parts = block.split("\n\n");
  if (parts.length < 3) return { table: block, notes: "" };
  return {
    table: [parts[0], parts.at(-1)].join("\n\n"),
    notes: parts.slice(1, -1).join("\n\n"),
  };
}

/** The text between the table's markers, without the line breaks that set it off. */
export function tableIn(text: string): string {
  return blockIn(text, TABLE_START, TABLE_END);
}

/** `text` with what's between the table's markers replaced by `table`. */
export function withTable(text: string, table: string): string {
  return withBlock(text, TABLE_START, TABLE_END, table);
}

/** The text between one pair of markers, without the line breaks that set it off. */
export function blockIn(text: string, startMarker: string, endMarker: string): string {
  return splitAtMarkers(text, startMarker, endMarker).inner.replace(/^\n/, "").replace(/\n$/, "");
}

/** `text` with what's between one pair of markers replaced by `inner`. */
export function withBlock(
  text: string,
  startMarker: string,
  endMarker: string,
  inner: string,
): string {
  const { before, after } = splitAtMarkers(text, startMarker, endMarker);
  return `${before}${startMarker}\n${inner}\n${endMarker}${after}`;
}

function splitAtMarkers(
  text: string,
  startMarker: string,
  endMarker: string,
): { before: string; inner: string; after: string } {
  const [start, end] = [text.indexOf(startMarker), text.indexOf(endMarker)];
  const once = (marker: string, at: number) => text.indexOf(marker, at + 1) === -1;
  if (start === -1 || end < start || !once(startMarker, start) || !once(endMarker, end)) {
    throw new Error(`The file needs one ${startMarker} followed by one ${endMarker}`);
  }
  return {
    before: text.slice(0, start),
    inner: text.slice(start + startMarker.length, end),
    after: text.slice(end + endMarker.length),
  };
}
