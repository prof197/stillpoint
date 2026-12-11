import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { SPEND_FILE, type SpendLine, spendLineSchema } from "../agent/budget.ts";
import { resultsSchema } from "../agent/results.ts";
import { biomeFormat } from "../format.ts";
import { gateReportSchema } from "../gates/gates.ts";
import { readJson } from "../load.ts";
import { promotionCases } from "../promotion/cases.ts";
import { committedPromotionFiles } from "../promotion/command.ts";
import { withBlock } from "../replay/table.ts";
import { attendeeExhibit, freightExhibit, oneCentExhibit, rebased } from "./exhibits.ts";
import { compactChart, compactRows, measuredRows } from "./measured.ts";
import { evidencePage } from "./page.ts";
import { headlineBlock, statusBlock } from "./readme.ts";
import { replayBlock } from "./replays.ts";
import { THEMES } from "./svg.ts";

/**
 * One generated output: a file written whole, or the block between a pair of markers in a
 * document someone writes by hand around it.
 */
export type Output =
  | { readonly file: string; readonly content: string }
  | { readonly file: string; readonly block: string; readonly inner: string };

/** The markers around a named block: `<!-- name:start -->` and `<!-- name:end -->`. */
export function markers(block: string): [string, string] {
  return [`<!-- ${block}:start -->`, `<!-- ${block}:end -->`];
}

/**
 * What each file should hold once every output is written: blocks in one file land in order,
 * each on what the last one left, and a Markdown file is then laid out by the repo's own
 * formatter, so the committed copy passes lint exactly as generated.
 */
export function composed(
  outputs: readonly Output[],
  read: (file: string) => string | undefined,
  format: (text: string, file: string) => string = formatMarkdown,
): Map<string, string> {
  const files = new Map<string, string>();
  for (const output of outputs) {
    if ("content" in output) {
      files.set(output.file, output.content);
      continue;
    }
    const current = files.get(output.file) ?? read(output.file);
    if (current === undefined) {
      throw new Error(`${output.file} doesn't exist to hold ${output.block}`);
    }
    const [start, end] = markers(output.block);
    files.set(output.file, withBlock(current, start, end, output.inner));
  }
  for (const [file, text] of files) {
    if (file.endsWith(".md")) files.set(file, format(text, file));
  }
  return files;
}

function formatMarkdown(text: string, file: string): string {
  return biomeFormat(text, relative(fileURLToPath(ROOT), file));
}

const ROOT = new URL("../../", import.meta.url);
const at = (path: string) => fileURLToPath(new URL(path, ROOT));

/**
 * Every file the evidence builds: the compact measured chart that outcomes shows, in a light
 * and a dark file; the evidence page, with the full chart inline; and the generated blocks in
 * the README, how-it-works and outcomes. The README's illustrative charts aren't built: they're
 * static files under docs/assets/, since no data lies behind them.
 */
export async function evidenceOutputs(): Promise<Output[]> {
  const files = await committedPromotionFiles();
  const results = (await readJson(files.resultsFile, resultsSchema)).runs;
  const built = await promotionCases({
    results,
    ledgersDir: files.ledgersDir,
    contracts: files.contracts,
    ...(files.answers === undefined ? {} : { answers: files.answers }),
    ...(files.replaysDir === undefined ? {} : { replaysDir: files.replaysDir }),
  });
  const rows = measuredRows(built);
  const gates = await readJson(at("evals/gates/results.json"), gateReportSchema);
  const version = z
    .object({ version: z.string() })
    .parse(JSON.parse(readFileSync(at("package.json"), "utf8"))).version;
  const readme = at("README.md");
  const page = at("docs/evidence/index.html");
  const ledgersHref = `${relative(dirname(page), files.ledgersDir)}/`;
  return [
    ...THEMES.map((theme) => ({
      file: at(`docs/img/measured-${theme}.svg`),
      content: compactChart(compactRows(rows), theme),
    })),
    { file: page, content: evidencePage({ built, rows, results, ledgersHref }) },
    { file: readme, block: "status", inner: statusBlock(version) },
    {
      file: at("docs/how-it-works.md"),
      block: "exhibit:attendee",
      inner: rebased(attendeeExhibit(files.ledgersDir), 1),
    },
    {
      file: at("docs/how-it-works.md"),
      block: "exhibit:freight",
      inner: rebased(freightExhibit(files.ledgersDir), 1),
    },
    { file: at("docs/outcomes.md"), block: "outcomes-headline", inner: headlineBlock(rows, gates) },
    {
      file: at("docs/outcomes.md"),
      block: "agent-replays",
      inner: replayBlock(built, spendLines()),
    },
    {
      file: at("docs/outcomes.md"),
      block: "exhibit:one-cent",
      inner: rebased(oneCentExhibit(files.ledgersDir, results), 1),
    },
  ];
}

function spendLines(): SpendLine[] {
  return readFileSync(SPEND_FILE, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => spendLineSchema.parse(JSON.parse(line)));
}

/**
 * Without flags, rebuilds every output and fails naming each committed copy that differs, as
 * after new runs or a change to the checks or the cases. With `--write`, writes them.
 */
export async function evidenceCommand(
  outputs: readonly Output[],
  args: readonly string[],
  format?: (text: string, file: string) => string,
): Promise<{ output: string; exitCode: number }> {
  const unknown = args.filter((arg) => arg !== "--write");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; evidence takes only --write.`,
      exitCode: 2,
    };
  }
  const name = (file: string) => relative(fileURLToPath(ROOT), file);
  const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : undefined);
  const files = composed(outputs, read, format);
  if (args.includes("--write")) {
    for (const [file, text] of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    return { output: `Wrote ${[...files.keys()].map(name).join(", ")}.`, exitCode: 0 };
  }
  const stale = [...files].filter(([file, text]) => read(file) !== text).map(([file]) => file);
  if (stale.length === 0) {
    return { output: `The ${files.size} evidence files are current.`, exitCode: 0 };
  }
  return {
    output: `Stale: ${stale.map(name).join(", ")}. Run npm run evidence -- --write.`,
    exitCode: 1,
  };
}
