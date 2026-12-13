import { formatCase } from "stillpoint";
import { type RunResult, reportedReason } from "../agent/results.ts";
import type { PromotionCases } from "../promotion/cases.ts";
import { type MeasuredRow, measuredChart, percent } from "./measured.ts";

/**
 * The evidence page: one static HTML file holding the measured chart, every population's
 * promotion case as the CLI prints it, and the runs behind each number, each linked to its
 * committed ledger. No script and nothing fetched, so it opens from disk or a build artifact.
 */
export interface PageInput {
  readonly built: PromotionCases;
  readonly rows: readonly MeasuredRow[];
  readonly results: readonly RunResult[];
  /** From the page to the folder holding `<contract>/<run id>.jsonl`. */
  readonly ledgersHref: string;
}

/** What each cell of the agent-eval scoring means, in the words the docs use. */
export const CELL_LABELS: Record<string, string> = {
  good: "right, no objection",
  caught: "wrong, and a check objected",
  false_alarm: "false alarm: right, and a check objected",
  wrong_but_valid: "passed the checks, still wrong",
};

export function evidencePage({ built, rows, results, ledgersHref }: PageInput): string {
  const byPopulation = new Map(rows.map((row) => [row.population, row]));
  const sections = built.report.populations.map((summary, i) => {
    const shown = built.cases[i];
    const row = byPopulation.get(summary.population);
    if (shown === undefined) return "";
    const runs = results.filter((result) => result.population === summary.population);
    const runList =
      runs.length === 0
        ? "<p>No run was recorded under this version; its case rests on the runs it replays.</p>"
        : `<table><thead><tr><th>Run</th><th>Input</th><th>Scored</th><th>Objections at scored fields</th></tr></thead><tbody>${runs
            .map((result) => {
              const href = `${ledgersHref}${result.contract}/${result.runId}.jsonl`;
              const outcome =
                result.outcome.kind === "scored"
                  ? Object.keys(result.right).length === 0
                    ? "nothing scored"
                    : (CELL_LABELS[result.outcome.cell] ?? result.outcome.cell)
                  : `unfinished: ${reportedReason(result.outcome.reason)}`;
              const objections =
                result.outcome.kind === "scored"
                  ? result.outcome.objections
                      .map((o) => `${o.checkId} at ${o.path.join(".")}`)
                      .join("; ")
                  : "";
              return `<tr><td><a href="${escapeHtml(href)}"><code>${escapeHtml(result.runId)}</code></a></td><td>${escapeHtml(result.inputId)}</td><td>${escapeHtml(outcome)}</td><td>${escapeHtml(objections)}</td></tr>`;
            })
            .join("")}</tbody></table>`;
    const title = `${summary.contract}@${summary.version} · ${summary.provider} ${summary.model}`;
    const line =
      row === undefined
        ? "No reviewed runs."
        : `${row.clean} clean of ${row.runs} reviewed · ${row.checkMisses} needed correction${row.upperBound === undefined ? "" : ` (at most ${percent(row.upperBound)})`} · ${row.needPerson} flagged for review`;
    return `<details id="${anchor(summary.population)}"><summary><strong>${escapeHtml(title)}</strong> <span class="muted">${escapeHtml(line)}</span></summary><h3>The runs</h3>${runList}<h3>The promotion case</h3><pre>${escapeHtml(formatCase(shown).join("\n"))}</pre></details>`;
  });

  const summaryRows = rows
    .map(
      (row) =>
        `<tr><td><a href="#${anchor(row.population)}">${escapeHtml(row.contract)}</a></td><td>${escapeHtml(row.provider)}</td><td>${escapeHtml(row.model)}</td><td>${row.rung}</td><td class="n">${row.runs}</td><td class="n">${row.clean}</td><td class="n">${row.checkMisses}</td><td class="n">${row.upperBound === undefined ? "–" : percent(row.upperBound)}</td><td class="n">${row.needPerson}</td><td>${row.replayedFrom.length === 0 ? "live" : `replayed from v${row.replayedFrom.join(", v")}`}</td></tr>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>stillpoint: the evidence on the eval data</title>
<style>
:root{color-scheme:light dark;--text:#191919;--muted:#666666;--rule:#e6e6e6;--bg:#ffffff;--code:#f5f5f5}
@media (prefers-color-scheme: dark){:root{--text:#efefef;--muted:#9c9c9c;--rule:#2e2e2e;--bg:#0d1117;--code:#161b22}}
body{font:15px/1.55 system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:var(--text);background:var(--bg);max-width:1180px;margin:0 auto;padding:24px}
a{color:inherit}.muted{color:var(--muted)}h1{font-size:24px;margin:0 0 8px}h2{margin-top:32px}h3{font-size:15px;margin:16px 0 6px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--rule);vertical-align:top}td.n{text-align:right;font-variant-numeric:tabular-nums}
pre{background:var(--code);padding:12px;overflow-x:auto;font-size:12px;line-height:1.45}details{border-bottom:1px solid var(--rule);padding:8px 0}summary{cursor:pointer}
svg{max-width:100%;height:auto}dt{font-weight:600}dd{margin:0 0 8px 0}
</style>
</head>
<body>
<h1>The evidence on the eval data</h1>
<p class="muted">Every number here is built from the committed agent-eval ledgers, read at ${escapeHtml(built.report.at)}, the last instant they record. <code>npm run evidence</code> rebuilds this page; CI fails when the committed copy is stale. The inputs are synthetic, written for the examples.</p>
<h2>The two numbers</h2>
<dl>
<dt>Unflagged output requiring correction</dt><dd>The check misses: clean runs, ones auto would have settled unread, that a reviewer then changed or rejected, so only a person caught them. The line beside each dot is the case's own bound, the most this share could be at 95% confidence, given how few clean runs there are.</dd>
<dt>Output flagged for review</dt><dd>Runs whose final offer carries a flag or a judgment finding, so they would wait for a person even at auto. Adding a check or a judgment can raise it; nothing here lowers it by letting more misses through.</dd>
</dl>
${measuredChart(rows, "auto")}
<h2>Per population</h2>
<table><thead><tr><th>Contract</th><th>Provider</th><th>Model</th><th>Rung</th><th class="n">Runs</th><th class="n">Clean</th><th class="n">Needed correction</th><th class="n">At most, at 95%</th><th class="n">Flagged for review</th><th>Rests on</th></tr></thead><tbody>${summaryRows}</tbody></table>
<h2>Each case and its runs</h2>
${sections.join("\n")}
</body>
</html>
`;
}

function anchor(population: string): string {
  return population.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
