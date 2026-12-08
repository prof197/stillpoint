import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AnyContract } from "stillpoint";
import { LEDGERS_DIR, RESULTS_FILE, resultsSchema } from "../agent/results.ts";
import { loadContracts, readJson } from "../load.ts";
import {
  barSchema,
  compareGates,
  type GateReport,
  gateReportSchema,
  renderGates,
} from "./gates.ts";

/** Where the comparison reads, and with `--write` writes. */
export interface GateFiles {
  readonly resultsFile: string;
  readonly ledgersDir: string;
  readonly barFile: string;
  /** The comparison as data, for OUTCOMES and the README to quote. */
  readonly reportFile: string;
  /** The same comparison as Markdown. */
  readonly markdownFile: string;
  readonly contracts: readonly AnyContract[];
}

export async function committedGateFiles(): Promise<GateFiles> {
  return {
    resultsFile: fileURLToPath(RESULTS_FILE),
    ledgersDir: fileURLToPath(LEDGERS_DIR),
    barFile: fileURLToPath(new URL("./bar.json", import.meta.url)),
    reportFile: fileURLToPath(new URL("./results.json", import.meta.url)),
    markdownFile: fileURLToPath(new URL("./report.md", import.meta.url)),
    contracts: await loadContracts(new URL("../../examples/", import.meta.url)),
  };
}

/**
 * Without flags, rebuilds the comparison from the committed runs and fails when it differs from
 * the committed report, as after a check change. With `--write`, writes it.
 */
export async function gatesCommand(
  files: GateFiles,
  args: readonly string[],
): Promise<{ output: string; exitCode: number }> {
  const unknown = args.filter((arg) => arg !== "--write");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; gates takes only --write.`,
      exitCode: 2,
    };
  }
  const report = compareGates({
    results: (await readJson(files.resultsFile, resultsSchema)).runs,
    ledgersDir: files.ledgersDir,
    contracts: files.contracts,
    bar: await readJson(files.barFile, barSchema),
  });
  const markdown = `# Gate comparison\n\n${renderGates(report)}\n`;
  const json = formatJson(report, files.reportFile);
  if (args.includes("--write")) {
    writeFileSync(files.reportFile, json);
    writeFileSync(files.markdownFile, markdown);
    return {
      output: `${markdown}\nWrote ${files.reportFile} and ${files.markdownFile}.`,
      exitCode: 0,
    };
  }
  const current = (file: string, text: string) =>
    existsSync(file) && readFileSync(file, "utf8") === text;
  const stale = !current(files.reportFile, json) || !current(files.markdownFile, markdown);
  return {
    output: stale
      ? `${markdown}\nThe committed gate comparison isn't the one the runs rebuild; after a deliberate change, run gates with --write.`
      : markdown,
    exitCode: stale ? 1 : 0,
  };
}

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BIOME = fileURLToPath(new URL("../../node_modules/.bin/biome", import.meta.url));

/** Laid out by the repo's formatter, as the committed file would be, so it passes the lint step. */
function formatJson(report: GateReport, file: string): string {
  const text = `${JSON.stringify(gateReportSchema.parse(report), null, 2)}\n`;
  const relative = file.startsWith(ROOT) ? file.slice(ROOT.length) : "evals/gates/results.json";
  return execFileSync(BIOME, ["format", `--stdin-file-path=${relative}`], {
    input: text,
    encoding: "utf8",
    cwd: ROOT,
    // The formatter has been seen to deadlock on stdin; fail the step instead of the commit hanging.
    timeout: 60_000,
  });
}
