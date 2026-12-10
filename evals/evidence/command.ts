import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { resultsSchema } from "../agent/results.ts";
import { readJson } from "../load.ts";
import { promotionCases } from "../promotion/cases.ts";
import { committedPromotionFiles } from "../promotion/command.ts";
import { illustrativeChart } from "./illustrative.ts";
import { measuredChart, measuredRows } from "./measured.ts";
import { evidencePage } from "./page.ts";
import { THEMES } from "./svg.ts";

/** One generated file, whole. */
export interface Output {
  readonly file: string;
  readonly content: string;
}

const ROOT = new URL("../../", import.meta.url);
const at = (path: string) => fileURLToPath(new URL(path, ROOT));

/**
 * Every file the evidence builds: the README's illustrative chart, the measured chart that
 * outcomes shows, each in a light and a dark file, and the evidence page.
 */
export async function evidenceOutputs(): Promise<Output[]> {
  const files = await committedPromotionFiles();
  const results = (await readJson(files.resultsFile, resultsSchema)).runs;
  const built = await promotionCases({
    results,
    ledgersDir: files.ledgersDir,
    contracts: files.contracts,
    ...(files.answers === undefined ? {} : { answers: files.answers }),
  });
  const rows = measuredRows(built);
  const page = at("docs/evidence/index.html");
  const ledgersHref = `${relative(dirname(page), files.ledgersDir)}/`;
  return [
    ...THEMES.map((theme) => ({
      file: at(`docs/img/illustrative-${theme}.svg`),
      content: illustrativeChart(theme),
    })),
    ...THEMES.map((theme) => ({
      file: at(`docs/img/measured-${theme}.svg`),
      content: measuredChart(rows, theme),
    })),
    { file: page, content: evidencePage({ built, rows, results, ledgersHref }) },
  ];
}

/**
 * Without flags, rebuilds every output and fails naming each committed copy that differs, as
 * after new runs or a change to the checks or the cases. With `--write`, writes them.
 */
export async function evidenceCommand(
  outputs: readonly Output[],
  args: readonly string[],
): Promise<{ output: string; exitCode: number }> {
  const unknown = args.filter((arg) => arg !== "--write");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; evidence takes only --write.`,
      exitCode: 2,
    };
  }
  const name = (file: string) => relative(fileURLToPath(ROOT), file);
  if (args.includes("--write")) {
    for (const { file, content } of outputs) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    return { output: `Wrote ${outputs.map((o) => name(o.file)).join(", ")}.`, exitCode: 0 };
  }
  const stale = outputs.filter(
    ({ file, content }) => !existsSync(file) || readFileSync(file, "utf8") !== content,
  );
  if (stale.length === 0) {
    return { output: `The ${outputs.length} evidence files are current.`, exitCode: 0 };
  }
  return {
    output: `Stale: ${stale.map((o) => name(o.file)).join(", ")}. Run npm run evidence -- --write.`,
    exitCode: 1,
  };
}
