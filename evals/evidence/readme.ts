import type { GateReport } from "../gates/gates.ts";
import type { MeasuredRow } from "./measured.ts";

/**
 * Outcomes' headline, read from the same cases and gate report the rest of outcomes uses, and
 * the README's status line, which names the version the package declares.
 */

/**
 * Three lines, one per number, each counted over live runs only: a later version's replayed
 * runs are the same runs judged again, and counting them twice would inflate every total. The
 * schema misses stand beside the false alarms the same checks raised, so the line never claims
 * the stops without their cost.
 */
export function headlineBlock(rows: readonly MeasuredRow[], gates: GateReport): string {
  const live = rows.filter((row) => row.replayedFrom.length === 0);
  const sum = (pick: (row: MeasuredRow) => number) => live.reduce((n, row) => n + pick(row), 0);
  const { total } = gates;
  const stopped = total.stoppedByCitations + total.stoppedByContract;
  const falseAlarms = total.falseAlarmsByCitations + total.falseAlarmsByContract;
  const atWrapper = gates.citationFalseAlarmsAtWrapper;
  const wrapperNote =
    atWrapper === 0
      ? ""
      : `, ${atWrapper} of them from citations whose path starts with \`result.\``;
  return [
    `- **Unflagged output requiring correction:** ${sum((r) => r.checkMisses)} of ${sum((r) => r.clean)} clean runs, judged against labeled right values across ${live.length} populations of live eval runs ([why that isn't enough to promote any of them](#promotion-cases-on-the-eval-ledgers)).`,
    `- **Output flagged for review:** ${sum((r) => r.needPerson)} of ${sum((r) => r.runs)} finished runs, each with a finding that sends it to a person even at auto ([per population](#the-two-numbers-on-the-eval-data)).`,
    `- **Passed the schema, still wrong:** ${total.wrongAccepted} first offers, of which the checks beyond the schema stopped ${stopped}; the same checks raised false alarms on ${falseAlarms} of ${total.rightAccepted} right first offers${wrapperNote} ([the gate comparison](#the-gate-comparison-against-its-bar)).`,
  ].join("\n");
}

export function statusBlock(version: string): string {
  return `Version ${version}, a reference implementation: tested, with no promise of support, and not on npm yet.`;
}
