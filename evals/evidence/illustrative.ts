import { at, escapeXml, FONT, styleFor, type Theme } from "./svg.ts";

/**
 * The README's concept chart: one AI step across versions, drawn from a hand-written series,
 * not from any ledger. It shows the shape the library is built to produce, so it carries no
 * model or contract names and no numbers on its axis, and it says "Illustrative" inside the
 * image, since an image travels without its caption.
 */

interface Point {
  /** Runs needing a person, as a share. */
  readonly person: number;
  /** Runs that passed the checks and were still wrong, as a share. */
  readonly miss: number;
}

/**
 * Version 1's reviews keep finding the same miss, so version 2 adds a check: misses drop, and
 * for a while more runs need a person, since the new check flags what used to slip through.
 * First offers then get cleaner, and once the evidence is in, a person promotes the step. At
 * auto, spot checks keep measuring misses on a share of clean runs.
 */
export const SERIES: readonly Point[] = [
  { person: 0.7, miss: 0.045 },
  { person: 0.58, miss: 0.04 },
  { person: 0.5, miss: 0.04 },
  { person: 0.45, miss: 0.035 },
  { person: 0.57, miss: 0.012 },
  { person: 0.43, miss: 0.01 },
  { person: 0.31, miss: 0.01 },
  { person: 0.23, miss: 0.006 },
  { person: 0.18, miss: 0.008 },
  { person: 0.15, miss: 0.005 },
  { person: 0.13, miss: 0.006 },
  { person: 0.12, miss: 0.005 },
  { person: 0.11, miss: 0.006 },
];

/** The first point of version 2, which adds a check. */
const BUMP = 4;
/** Promotion falls between this point and the next. */
const PROMOTED = 9;

const WIDTH = 760;
const HEIGHT = 364;
const PLOT = { left: 56, right: 716, top: 92, bottom: 318 };

function firstOf(series: keyof Point, i: number): number {
  return SERIES[i]?.[series] ?? 0;
}

export function illustrativeChart(theme: Theme): string {
  const x = (i: number) =>
    PLOT.left + ((PLOT.right - PLOT.left) * i) / Math.max(SERIES.length - 1, 1);
  const y = (share: number) => PLOT.bottom - (PLOT.bottom - PLOT.top) * share;
  const path = (pick: (point: Point) => number) =>
    SERIES.map((point, i) => `${i === 0 ? "M" : "L"}${at(x(i))} ${at(y(pick(point)))}`).join(" ");
  const bumpX = (x(BUMP - 1) + x(BUMP)) / 2;
  const promotedX = (x(PROMOTED) + x(PROMOTED + 1)) / 2;
  const last = SERIES.length - 1;
  const lastPoint = SERIES[last] ?? { person: 0, miss: 0 };
  const spotChecks = [10.2, 10.8, 11.4, 12].map((i) => x(i));

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}" font-family="${FONT}" font-size="13" role="img" aria-labelledby="title desc">`,
    `<title id="title">Illustrative: one AI step across versions</title>`,
    `<desc id="desc">${escapeXml(
      "A concept chart, not measured data. Runs that passed the checks and were still wrong stay near zero. Runs needing a person fall as first offers get cleaner, rise for a while when version 2 adds a check, and keep falling until a person promotes the step to auto. Spot checks continue after promotion.",
    )}</desc>`,
    styleFor(theme),
    `<text class="text" x="${PLOT.left}" y="30" font-size="16" font-weight="600">One AI step, from every run reviewed to auto</text>`,
    `<text class="muted" x="${PLOT.left}" y="52">A concept, not data: the shape stillpoint is built to produce.</text>`,
    `<rect class="frame" x="${WIDTH - 148}" y="14" width="132" height="30" rx="6" fill="none" stroke-width="1.5"/>`,
    `<text class="text" x="${WIDTH - 82}" y="34" text-anchor="middle" font-size="14" font-weight="700" letter-spacing="1.5">ILLUSTRATIVE</text>`,
    // Version bands and events.
    `<text class="muted" x="${at((PLOT.left + bumpX) / 2)}" y="${PLOT.top - 14}" text-anchor="middle">version 1</text>`,
    `<text class="muted" x="${at((bumpX + PLOT.right) / 2)}" y="${PLOT.top - 14}" text-anchor="middle">version 2</text>`,
    `<line class="axis" x1="${at(bumpX)}" x2="${at(bumpX)}" y1="${PLOT.top - 8}" y2="${PLOT.bottom}" stroke-width="1.5" stroke-dasharray="4 4"/>`,
    `<text class="text" x="${at(bumpX + 6)}" y="${PLOT.top + 6}">adds a check</text>`,
    `<line class="axis" x1="${at(promotedX)}" x2="${at(promotedX)}" y1="${PLOT.top - 8}" y2="${PLOT.bottom}" stroke-width="1.5"/>`,
    `<text class="text" x="${at(promotedX + 6)}" y="${PLOT.top + 6}">promoted to auto</text>`,
    // Axes: a baseline and words, no numbers, since none of this was measured.
    `<line class="axis" x1="${PLOT.left}" x2="${PLOT.right}" y1="${PLOT.bottom}" y2="${PLOT.bottom}"/>`,
    `<text class="muted" x="${PLOT.left - 8}" y="${PLOT.bottom + 4}" text-anchor="end">none</text>`,
    `<text class="muted" transform="translate(${PLOT.left - 30} ${(PLOT.top + PLOT.bottom) / 2}) rotate(-90)" text-anchor="middle">share of runs</text>`,
    `<text class="muted" x="${PLOT.left}" y="${PLOT.bottom + 22}">runs over time →</text>`,
    // Spot checks after promotion: a share of clean runs still goes to a person.
    ...spotChecks.map(
      (cx) =>
        `<line class="miss-line" x1="${at(cx)}" x2="${at(cx)}" y1="${PLOT.bottom + 6}" y2="${PLOT.bottom + 14}" stroke-width="2" stroke-linecap="round"/>`,
    ),
    `<text class="muted" x="${PLOT.right}" y="${PLOT.bottom + 34}" text-anchor="end">spot checks keep measuring misses</text>`,
    // The two series, each labeled at its end so no reader needs the color.
    `<path class="person-line" d="${path((point) => point.person)}" fill="none" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`,
    `<path class="miss-line" d="${path((point) => point.miss)}" fill="none" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`,
    `<circle class="person" cx="${at(x(last))}" cy="${at(y(lastPoint.person))}" r="4"/>`,
    `<circle class="miss" cx="${at(x(last))}" cy="${at(y(lastPoint.miss))}" r="4"/>`,
    `<text class="text" x="${at(x(0))}" y="${at(y(firstOf("person", 0)) - 14)}" font-weight="600">Runs needing a person</text>`,
    `<text class="text" x="${at(x(5))}" y="${at(y(firstOf("miss", 5)) - 10)}" font-weight="600">Passed the checks, still wrong</text>`,
    `</svg>`,
  ];
  return `${parts.join("\n")}\n`;
}
