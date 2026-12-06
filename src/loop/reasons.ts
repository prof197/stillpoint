import type { Reason } from "../ledger/index.ts";
import type { ExplainedReason } from "./api.ts";

/** The reason with the sentence an agent reads: what happened, and whether it can act on it. */
export function explainReason(reason: Reason): ExplainedReason {
  return { ...reason, message: sentenceFor(reason) };
}

function sentenceFor(reason: Reason): string {
  switch (reason.kind) {
    case "blocker":
      return `${reason.finding.checkId} blocks the submit at ${path(reason)}: ${reason.finding.message}`;
    case "missing":
      return `No value yet for ${reason.fields.join(", ")}.`;
    case "flag":
      return `${reason.finding.checkId} flagged ${path(reason)} for a person to look at: ${reason.finding.message}`;
    case "as_is":
      return "Submitted as_is, so a person reviews the run whatever the checks found.";
    case "assist":
      return "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix.";
    case "exhausted":
      return `The run reached its limit of ${reason.limit} blocked submits, so it went to a person as it stands and takes no more offers.`;
    case "spot_check":
      return `A person checks one in every ${reason.every} clean runs in this population, to see the checks still catch what they should. This is one; nothing in the offer caused it, and there's nothing to fix.`;
  }
}

/** A finding can sit at several dotted paths, as one check covering two fields does. */
function path(reason: Extract<Reason, { kind: "blocker" | "flag" }>): string {
  return reason.finding.path.join(", ");
}
