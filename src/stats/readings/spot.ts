import type { LabeledCase, StoredEvent } from "../../ledger/index.ts";
import type { Rate } from "../types.ts";

/** One spot-checked run a person has judged, and whether they found the agent's work wrong. */
export interface SpotCheck {
  readonly runId: string;
  readonly corrected: boolean;
}

/**
 * The spot checks a person has judged, in the order their runs started. A run is a spot check
 * when a submit of it carried the spot_check reason, which only a population at auto gives. It
 * counts once a person settled or rejected it, by their last such review; a rejection counts as
 * a correction, since refusing the work outright is at least as much evidence of drift as fixing
 * a field. Automated reviews don't count: a spot check is a person's look.
 */
export function spotChecksOf(
  runs: readonly { readonly runId: string; readonly events: readonly StoredEvent[] }[],
  casesByRun: ReadonlyMap<string, readonly LabeledCase[]>,
): SpotCheck[] {
  const checks: SpotCheck[] = [];
  for (const { runId, events } of runs) {
    const spotChecked = events.some(
      (event) =>
        event.type === "submitted" && event.reasons.some((reason) => reason.kind === "spot_check"),
    );
    if (!spotChecked) continue;
    const judged = (casesByRun.get(runId) ?? []).findLast(
      (labeled) =>
        labeled.reviewer.kind === "person" &&
        (labeled.action === "reject" || labeled.acceptedValues !== undefined),
    );
    if (judged === undefined) continue;
    checks.push({
      runId,
      corrected: judged.action === "reject" || judged.changedFields.length > 0,
    });
  }
  return checks;
}

export function correctedRate(checks: readonly SpotCheck[]): Rate {
  return { count: checks.filter((check) => check.corrected).length, of: checks.length };
}
