import type { GateReport } from "../gates/gates.ts";
import type { MeasuredRow } from "./measured.ts";

/**
 * The README's generated blocks besides the exhibit: the quickstart, quoted whole from the file
 * its test runs; the outcomes headline, read from the same cases and gate report the outcomes
 * record uses; and the status line, which names the version the package declares.
 */

export function quickstartBlock(source: string): string {
  return `\`\`\`ts\n${source}\`\`\``;
}

/**
 * Three lines, one per number, each counted over live runs only: a later version's replayed
 * runs are the same runs judged again, and counting them twice would inflate every total.
 */
export function headlineBlock(rows: readonly MeasuredRow[], gates: GateReport): string {
  const live = rows.filter((row) => row.replayedFrom.length === 0);
  const sum = (pick: (row: MeasuredRow) => number) => live.reduce((n, row) => n + pick(row), 0);
  const stopped = gates.total.stoppedByCitations + gates.total.stoppedByContract;
  return [
    `- **Unflagged output requiring correction:** ${sum((r) => r.checkMisses)} of ${sum((r) => r.clean)} clean runs, judged against labeled right values across ${live.length} populations of live eval runs ([why that isn't enough to promote any of them](docs/outcomes.md#promotion-cases-on-the-eval-ledgers)).`,
    `- **Output flagged for review:** ${sum((r) => r.needPerson)} of ${sum((r) => r.runs)} finished runs, each with a finding that sends it to a person even at auto ([per population](docs/outcomes.md#the-two-numbers-on-the-eval-data)).`,
    `- **Passed the schema, still wrong:** ${gates.total.wrongAccepted} first offers, of which the checks beyond the schema stopped ${stopped} ([the gate comparison](docs/outcomes.md#the-gate-comparison-against-its-bar)).`,
  ].join("\n");
}

export function statusBlock(version: string): string {
  return `Version ${version}, a reference implementation: it works and is tested, but comes with no promise of support, and nothing is published to npm yet.`;
}
