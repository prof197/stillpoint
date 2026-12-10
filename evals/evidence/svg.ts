/**
 * What the measured charts share: two themes, one per GitHub color scheme, and escaping. A README image
 * can't follow GitHub's theme setting from inside one file, since a media query in an SVG reads
 * the operating system's, so each chart is written once per theme and a `<picture>` picks one.
 * The page inlines a third form, `auto`, whose colors follow the browser.
 */

export const THEMES = ["light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

interface Palette {
  readonly text: string;
  readonly muted: string;
  readonly grid: string;
  readonly axis: string;
  /** Unflagged output requiring correction, the check misses: the number held near zero. */
  readonly miss: string;
  /** Output flagged for review: the number that comes down. */
  readonly person: string;
}

// The two series colors are the first two slots of a categorical palette checked for color
// blindness on both surfaces, assigned as the README's illustrative chart assigns them: orange
// for check misses, blue for flagged output. Orange sits just under 3:1 on white, so every
// series also carries a direct text label. Backgrounds stay transparent, so the image sits on
// GitHub's own page.
const PALETTES: Record<Theme, Palette> = {
  light: {
    text: "#191919",
    muted: "#666666",
    grid: "#e6e6e6",
    axis: "#bdbdbd",
    miss: "#f47230",
    person: "#257de0",
  },
  dark: {
    text: "#efefef",
    muted: "#9c9c9c",
    grid: "#2e2e2e",
    axis: "#5c5c5c",
    miss: "#e76624",
    person: "#338ced",
  },
};

function rules(palette: Palette): string {
  return [
    `.text{fill:${palette.text}}`,
    `.muted{fill:${palette.muted}}`,
    `.grid{stroke:${palette.grid}}`,
    `.axis{stroke:${palette.axis}}`,
    `.miss{fill:${palette.miss}}`,
    `.miss-line{stroke:${palette.miss}}`,
    `.person{fill:${palette.person}}`,
    `.person-line{stroke:${palette.person}}`,
    `.frame{stroke:${palette.muted}}`,
  ].join("");
}

/** The chart's `<style>`: one theme's colors, or `auto`'s light ones switched by a media query. */
export function styleFor(theme: Theme | "auto"): string {
  if (theme !== "auto") return `<style>${rules(PALETTES[theme])}</style>`;
  return `<style>${rules(PALETTES.light)}@media (prefers-color-scheme: dark){${rules(PALETTES.dark)}}</style>`;
}

export const FONT = "system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif";

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Coordinates rounded to a tenth, so the committed files don't churn on float noise. */
export function at(value: number): string {
  return String(Math.round(value * 10) / 10);
}
