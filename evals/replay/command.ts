import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AnyContract } from "stillpoint";
import { LEDGERS_DIR, RESULTS_FILE, type Results, resultsSchema } from "../agent/results.ts";
import { loadContracts, readJson } from "../load.ts";
import { formatReport, type ReplayReport, replay } from "./replay.ts";
import { renderTable, tableIn, withTable } from "./table.ts";

/** Where replay reads, and with `--write` rewrites. */
export interface ReplayFiles {
  readonly resultsFile: string;
  readonly ledgersDir: string;
  readonly readmeFile: string;
  readonly contracts: readonly AnyContract[];
}

/** The committed agent-eval results and ledgers, the README and the example contracts. */
export async function committedFiles(): Promise<ReplayFiles> {
  return {
    resultsFile: fileURLToPath(RESULTS_FILE),
    ledgersDir: fileURLToPath(LEDGERS_DIR),
    readmeFile: fileURLToPath(new URL("../../README.md", import.meta.url)),
    contracts: await loadContracts(new URL("../../examples/", import.meta.url)),
  };
}

/** Everything a replay found, with the table it rebuilt and the one README holds. */
export interface Replayed {
  readonly results: Results;
  readonly report: ReplayReport;
  readonly table: string;
  /** What README holds between its markers now. */
  readonly readmeTable: string;
}

export async function replayFiles(files: ReplayFiles): Promise<Replayed> {
  const results = await readJson(files.resultsFile, resultsSchema);
  const report = replay({ ...files, results: results.runs });
  const table = renderTable(report.rescored);
  const readmeTable = tableIn(readFileSync(files.readmeFile, "utf8"));
  return { results, report, table, readmeTable };
}

export interface CommandResult {
  readonly output: string;
  readonly exitCode: number;
}

/**
 * Without flags, reports and fails on a moved case, an error or a stale README table. With
 * `--write`, after a deliberate check change, records the current scores in the results file
 * and rebuilds the table; it refuses while any result can't be replayed, since it would have
 * nothing true to write for it.
 */
export async function replayCommand(
  files: ReplayFiles,
  args: readonly string[],
): Promise<CommandResult> {
  const unknown = args.filter((arg) => arg !== "--write");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; replay takes only --write.`,
      exitCode: 2,
    };
  }
  const { results, report, table, readmeTable } = await replayFiles(files);
  const tableIsCurrent = readmeTable === table;
  const lines = [formatReport(report)];
  if (!args.includes("--write")) {
    if (!tableIsCurrent) {
      lines.push("README.md's agent-eval table isn't the one the ledgers rebuild.");
    }
    const stale = report.moved.length > 0 || !tableIsCurrent;
    if (stale) lines.push("After a deliberate check change, run replay with --write.");
    return { output: lines.join("\n"), exitCode: stale || report.errors.length > 0 ? 1 : 0 };
  }
  if (report.errors.length > 0) {
    lines.push("Nothing was written: fix the errors first.");
    return { output: lines.join("\n"), exitCode: 1 };
  }
  writeResults(files.resultsFile, { ...results, runs: [...report.rescored] });
  writeFileSync(files.readmeFile, withTable(readFileSync(files.readmeFile, "utf8"), table));
  lines.push(
    `Wrote the current scores to ${files.resultsFile} and rebuilt the table in ${files.readmeFile}.`,
  );
  return { output: lines.join("\n"), exitCode: 0 };
}

const BIOME = fileURLToPath(new URL("../../node_modules/.bin/biome", import.meta.url));

/**
 * Laid out by the repo's own formatter, so a rewritten file passes the lint step as written.
 * It reads the text from stdin under the committed file's name, which also formats a temp copy.
 */
export function writeResults(file: string, results: Results): void {
  const text = `${JSON.stringify(resultsSchema.parse(results), null, 2)}\n`;
  const formatted = execFileSync(BIOME, ["format", "--stdin-file-path=evals/agent/results.json"], {
    input: text,
    encoding: "utf8",
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    // The formatter has been seen to deadlock on stdin; fail the step instead of the commit hanging.
    timeout: 60_000,
  });
  writeFileSync(file, formatted);
}
