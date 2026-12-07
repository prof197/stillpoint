import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AnswersLookup,
  type AnyContract,
  type BlindLabels,
  blindLabelsSchema,
  formatCase,
  readCacheFile,
} from "stillpoint";
import { LEDGERS_DIR, RESULTS_FILE, resultsSchema } from "../agent/results.ts";
import { loadContracts, readJson } from "../load.ts";
import { type PromotionCases, promotionCases, promotionReportSchema } from "./cases.ts";

/** Where the cases are read from, and with `--write` written. */
export interface PromotionFiles {
  readonly resultsFile: string;
  readonly ledgersDir: string;
  /** Each population's summary as data, for OUTCOMES and DESIGN to quote. */
  readonly reportFile: string;
  /** The summaries and every case in full, as Markdown. */
  readonly markdownFile: string;
  readonly contracts: readonly AnyContract[];
  /** Answers by request key beyond the ledgers' own, such as the committed cache. */
  readonly answers?: AnswersLookup;
  /** People's blind answers to judgment questions. */
  readonly blindLabels?: readonly BlindLabels[];
}

/** The judgment answers the committed runs were given once, live, so CI judges them with no key. */
export const ANSWERS_FILE = new URL("../judgment/answers.jsonl", import.meta.url);
/** People's blind label files, one JSON document each. */
export const LABELS_DIR = new URL("../judgment/labels/", import.meta.url);

export async function committedPromotionFiles(): Promise<PromotionFiles> {
  const cached = readCacheFile(fileURLToPath(ANSWERS_FILE));
  return {
    resultsFile: fileURLToPath(RESULTS_FILE),
    ledgersDir: fileURLToPath(LEDGERS_DIR),
    reportFile: fileURLToPath(new URL("./results.json", import.meta.url)),
    markdownFile: fileURLToPath(new URL("./report.md", import.meta.url)),
    contracts: await loadContracts(new URL("../../examples/", import.meta.url)),
    answers: (key) => cached.get(key)?.answers,
    blindLabels: await readBlindLabels(fileURLToPath(LABELS_DIR)),
  };
}

/** Every label file in a folder, in name order; none when the folder doesn't exist yet. */
export async function readBlindLabels(dir: string): Promise<BlindLabels[]> {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  return Promise.all(names.map((name) => readJson(join(dir, name), blindLabelsSchema)));
}

/**
 * Without flags, builds every population's case from the committed runs and fails when the
 * committed report differs, as after a change to the case or the checks. With `--write`, writes
 * it.
 */
export async function promotionCommand(
  files: PromotionFiles,
  args: readonly string[],
): Promise<{ output: string; exitCode: number }> {
  const unknown = args.filter((arg) => arg !== "--write");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; promotion takes only --write.`,
      exitCode: 2,
    };
  }
  const built = await promotionCases({
    results: (await readJson(files.resultsFile, resultsSchema)).runs,
    ledgersDir: files.ledgersDir,
    contracts: files.contracts,
    ...(files.answers === undefined ? {} : { answers: files.answers }),
    ...(files.blindLabels === undefined ? {} : { blindLabels: files.blindLabels }),
  });
  const markdown = formatted(renderPromotion(built), files.markdownFile, "report.md");
  const json = formatted(
    `${JSON.stringify(promotionReportSchema.parse(built.report), null, 2)}\n`,
    files.reportFile,
    "results.json",
  );
  const summary = summaryLines(built).join("\n");
  if (args.includes("--write")) {
    writeFileSync(files.reportFile, json);
    writeFileSync(files.markdownFile, markdown);
    return {
      output: `${summary}\n\nWrote ${files.reportFile} and ${files.markdownFile}.`,
      exitCode: 0,
    };
  }
  const current = (file: string, text: string) =>
    existsSync(file) && readFileSync(file, "utf8") === text;
  const stale = !current(files.reportFile, json) || !current(files.markdownFile, markdown);
  return {
    output: stale
      ? `${summary}\n\nThe committed promotion cases aren't the ones the runs build; after a deliberate change, run promotion with --write.`
      : summary,
    exitCode: stale ? 1 : 0,
  };
}

/** One line per population: its lead row and how many reasons the case gives each way. */
function summaryLines({ report }: PromotionCases): string[] {
  return report.populations.map((p) => {
    const row = p.people.clean > 0 ? p.people : p.automated;
    const who = p.people.clean > 0 ? "people" : "automated";
    const lead =
      row === undefined || row.clean === 0
        ? "no clean run"
        : `${who} ${row.agreed}/${row.clean} agreed, at least ${percent(row.lowerBound)}`;
    return `${p.contract}@${p.version} ${p.provider} ${p.model}: ${lead}; ${p.for.length} for, ${p.against.length} against`;
  });
}

/** The report: a table per contract, what each case shows for and against, then every case. */
export function renderPromotion({ report, cases }: PromotionCases): string {
  const lines: string[] = [
    "# Promotion cases on the eval ledgers",
    "",
    `Each population's promotion case, built from the committed agent-eval ledgers alone and read at ${report.at}, the last instant they record. Nothing here promotes anything: a person decides, on the case, by its hash. Rebuild it with \`npm run promotion\`.`,
    "",
  ];
  const contracts = [...new Set(report.populations.map((p) => `${p.contract}@${p.version}`))];
  for (const contract of contracts) {
    const rows = report.populations.filter((p) => `${p.contract}@${p.version}` === contract);
    lines.push(
      `## ${contract}`,
      "",
      "| Provider | Model | Runs reviewed | Unfinished | People: clean, agreed | Automated: clean, agreed | Lower bound |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const p of rows) {
      const auto = p.automated;
      const bound = p.people.clean > 0 ? p.people.lowerBound : auto?.lowerBound;
      lines.push(
        `| ${p.provider} | ${p.model} | ${p.finished} | ${p.unfinished} | ${p.people.clean}, ${p.people.agreed} | ${auto === undefined ? "none" : `${auto.clean}, ${auto.agreed}`} | ${percent(bound)} |`,
      );
    }
    lines.push("");
    for (const p of rows) {
      lines.push(`### ${p.provider} ${p.model}`, "", p.carryover, "");
      lines.push("For:", "", ...bullets(p.for), "", "Against:", "", ...bullets(p.against), "");
    }
  }
  lines.push("## The cases in full", "");
  for (const shown of cases) {
    const summary = report.populations.find((p) => p.population === shown.population);
    lines.push(
      `### ${shown.population.split(" ")[0]} ${summary?.provider ?? ""} ${summary?.model ?? ""}`,
      "",
      "```text",
      ...formatCase(shown),
      "",
      `Case ${summary?.caseHash ?? ""}`,
      "```",
      "",
    );
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function bullets(items: readonly string[]): string[] {
  return items.length === 0 ? ["- nothing"] : items.map((item) => `- ${item}`);
}

function percent(value: number | undefined): string {
  return value === undefined ? "none" : `${(Math.round(value * 1000) / 10).toFixed(1)}%`;
}

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const BIOME = fileURLToPath(new URL("../../node_modules/.bin/biome", import.meta.url));

/** Laid out by the repo's formatter, as the committed file would be, so it passes the lint step. */
function formatted(text: string, file: string, fallback: string): string {
  const relative = file.startsWith(ROOT) ? file.slice(ROOT.length) : `evals/promotion/${fallback}`;
  return execFileSync(BIOME, ["format", `--stdin-file-path=${relative}`], {
    input: text,
    encoding: "utf8",
    cwd: ROOT,
  });
}
