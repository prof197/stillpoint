import type { PromotionCase } from "stillpoint";
import type { PopulationSummary, PromotionCases } from "../promotion/cases.ts";
import { at, escapeXml, FONT, styleFor, type Theme } from "./svg.ts";

/**
 * The two numbers per population, read from the promotion cases the committed eval ledgers
 * build: how many clean runs passed the checks and were still wrong, with the case's own 95%
 * bound, and how many runs needed a person.
 */
export interface MeasuredRow {
  readonly population: string;
  /** `name@version`. */
  readonly contract: string;
  readonly provider: string;
  readonly model: string;
  /** Reviewed runs the numbers are read over: the population's own, and replayed ones that count. */
  readonly runs: number;
  /** Runs auto would have settled unread. */
  readonly clean: number;
  /** Clean runs a reviewer then changed or rejected: passed the checks, still wrong. */
  readonly checkMisses: number;
  /** The most the check-miss rate could be, at 95% confidence; absent with no clean run. */
  readonly upperBound?: number;
  /** Runs whose final offer drew a finding, so they needed a person even at auto. */
  readonly needPerson: number;
  /** Who reviewed the clean runs the bound is read from. */
  readonly reviewer: "person" | "automated";
  /** The earlier versions whose runs this one replays, if any. */
  readonly replayedFrom: readonly number[];
  /** The population's rung when the case was read. */
  readonly rung: PromotionCase["rung"];
}

/**
 * Each population's row. A case leads with people's reviews when it has any, since those are
 * what a promotion rests on; otherwise with the automated reviewer's, labeled so. The rows are
 * never pooled. A later version that carries runs over through replay reads them over the
 * earlier populations' reviewed runs, each judged again under it.
 */
export function measuredRows({ report, cases }: PromotionCases): MeasuredRow[] {
  const finished = new Map(report.populations.map((p) => [p.population, p.finished]));
  const rows: MeasuredRow[] = [];
  report.populations.forEach((summary, i) => {
    const shown = cases[i];
    if (shown === undefined) throw new Error(`No case for ${summary.population}`);
    const row = rowOf(summary, shown, finished);
    if (row.runs > 0) rows.push(row);
  });
  return rows;
}

function rowOf(
  summary: PopulationSummary,
  shown: PromotionCase,
  finished: ReadonlyMap<string, number>,
): MeasuredRow {
  const people = shown.agreement.find((row) => row.reviewer === "person");
  const automated = shown.agreement.find((row) => row.reviewer === "automated");
  const lead = people !== undefined && people.clean > 0 ? people : (automated ?? people);
  const replayed = shown.carryover.counts
    ? shown.carryover.from.reduce((sum, from) => sum + (finished.get(from.population) ?? 0), 0)
    : 0;
  const runs = summary.finished + replayed;
  const clean = shown.agreement.reduce((sum, row) => sum + row.clean, 0);
  const lowerBound = lead?.lowerBound;
  return {
    population: summary.population,
    contract: `${summary.contract}@${summary.version}`,
    provider: summary.provider,
    model: summary.model,
    runs,
    clean,
    checkMisses: lead === undefined ? 0 : lead.clean - lead.agreed,
    ...(lowerBound === undefined ? {} : { upperBound: 1 - lowerBound }),
    needPerson: runs - clean,
    reviewer: lead?.reviewer === "person" ? "person" : "automated",
    replayedFrom: shown.carryover.counts ? shown.carryover.from.map((from) => from.version) : [],
    rung: shown.rung,
  };
}

const ROW = 20;
const GROUP_GAP = 30;
const TOP = 104;
const LABEL = 330;
const PANEL = 300;
const GAP = 56;
const WIDTH = LABEL + PANEL * 2 + GAP + 24;

/**
 * Per population: check misses as a dot with a line to their 95% upper bound, and runs needing
 * a person as a bar. Each mark carries a `<title>`, which a browser shows on hover.
 */
export function measuredChart(rows: readonly MeasuredRow[], theme: Theme | "auto"): string {
  const left = (share: number) => LABEL + share * PANEL;
  const right = (share: number) => LABEL + PANEL + GAP + share * PANEL;
  const marks: string[] = [];
  let y = TOP;
  let group: string | undefined;
  for (const row of rows) {
    if (row.contract !== group) {
      y += GROUP_GAP;
      marks.push(
        `<text class="text" x="16" y="${y}" font-weight="600">${escapeXml(row.contract)}</text>`,
      );
      y += 6;
      group = row.contract;
    }
    y += ROW;
    const mid = y - 4;
    const from =
      row.replayedFrom.length === 0 ? "" : `replayed from v${row.replayedFrom.join(", v")}: `;
    marks.push(
      `<text class="muted" x="28" y="${y}">${escapeXml(row.model)}</text>`,
      `<text class="muted" x="${LABEL - 12}" y="${y}" text-anchor="end">${escapeXml(`${from}${row.clean} clean of ${row.runs}`)}</text>`,
    );
    const missShare = row.clean === 0 ? 0 : row.checkMisses / row.clean;
    const missTitle =
      row.upperBound === undefined
        ? `${row.contract} ${row.model}: no clean run, so no bound`
        : `${row.contract} ${row.model}: ${row.checkMisses} of ${row.clean} clean runs passed the checks and were still wrong; at most ${percent(row.upperBound)} at 95% confidence (${row.reviewer === "person" ? "people's reviews" : "automated reviewer"})`;
    if (row.upperBound !== undefined) {
      marks.push(
        `<line class="miss-line" x1="${at(left(missShare))}" x2="${at(left(row.upperBound))}" y1="${mid}" y2="${mid}" stroke-width="2" stroke-linecap="round"><title>${escapeXml(missTitle)}</title></line>`,
        `<circle class="miss" cx="${at(left(missShare))}" cy="${mid}" r="4.5"><title>${escapeXml(missTitle)}</title></circle>`,
      );
    } else {
      marks.push(
        `<text class="muted" x="${LABEL + 4}" y="${y}">no clean run<title>${escapeXml(missTitle)}</title></text>`,
      );
    }
    const personShare = row.needPerson / row.runs;
    const personTitle = `${row.contract} ${row.model}: ${row.needPerson} of ${row.runs} runs needed a person`;
    marks.push(
      personShare === 0
        ? `<text class="muted" x="${at(right(0) + 4)}" y="${y}">none<title>${escapeXml(personTitle)}</title></text>`
        : `<rect class="person" x="${at(right(0))}" y="${mid - 6}" width="${at(personShare * PANEL)}" height="12" rx="3"><title>${escapeXml(personTitle)}</title></rect>`,
    );
  }
  const promoted = rows.filter((row) => row.rung === "auto").length;
  const byPeople = rows.filter((row) => row.reviewer === "person").length;
  const subtitle = `${promoted === 0 ? "No population has been promoted." : `${promoted} of ${rows.length} populations are at auto.`} Replayed rows judge an earlier version's runs again.`;
  const footer =
    byPeople === 0
      ? "Every bound here reads an automated reviewer's approvals against right values labeled before the runs; no person has reviewed these runs."
      : `${byPeople} of ${rows.length} bounds read people's reviews; the rest read an automated reviewer's, never pooled with them.`;
  const bottom = y + 12;
  const height = bottom + 64;
  const grid: string[] = [];
  for (const share of [0, 0.25, 0.5, 0.75, 1]) {
    for (const x of [left(share), right(share)]) {
      grid.push(
        `<line class="grid" x1="${at(x)}" x2="${at(x)}" y1="${TOP + 14}" y2="${bottom}"/>`,
        `<text class="muted" x="${at(x)}" y="${bottom + 18}" text-anchor="middle">${share * 100}%</text>`,
      );
    }
  }
  return `${[
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" font-family="${FONT}" font-size="13" role="img" aria-labelledby="measured-title">`,
    `<title id="measured-title">Measured on the eval data: check misses and runs needing a person, per population</title>`,
    styleFor(theme),
    `<text class="text" x="16" y="28" font-size="16" font-weight="600">Measured on the eval data, per population</text>`,
    `<text class="muted" x="16" y="50">Synthetic inputs. ${escapeXml(subtitle)}</text>`,
    `<text class="text" x="${LABEL}" y="${TOP}" font-weight="600">Passed the checks, still wrong</text>`,
    `<text class="muted" x="${LABEL}" y="${TOP + 16}" font-size="12">dot: measured · line: the most it could be, at 95%</text>`,
    `<text class="text" x="${LABEL + PANEL + GAP}" y="${TOP}" font-weight="600">Runs needing a person</text>`,
    `<text class="muted" x="${LABEL + PANEL + GAP}" y="${TOP + 16}" font-size="12">a flag or judgment finding on the final offer</text>`,
    ...grid,
    ...marks,
    `<text class="muted" x="16" y="${height - 14}" font-size="12">${escapeXml(footer)} Rebuild with npm run evidence.</text>`,
    `</svg>`,
  ].join("\n")}\n`;
}

export function percent(share: number): string {
  return `${(Math.round(share * 1000) / 10).toFixed(1)}%`;
}
