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
    case "revise":
      return `${reason.finding.checkId} flagged ${path(reason)}, and you may revise it: ${reason.finding.message} Offer a revision and submit again; a person will see what was flagged and what you changed.`;
    case "revised":
      return `The run was revised against ${reason.findings.length === 1 ? "a flag" : `${reason.findings.length} flags`} at an earlier submit, so a person sees what was flagged and what changed before it settles. There's nothing more to fix.`;
    case "judgment_failed":
      return "The model that judges this contract's work couldn't answer, so a person judges it instead. Nothing in the offer caused it, and there's nothing to fix.";
    case "as_is":
      return "Submitted as_is, so a person reviews the run whatever the checks found.";
    case "assist":
      return "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix.";
    case "exhausted":
      return `The run reached its limit of ${reason.limit} blocked submits, so it went to a person as it stands and takes no more offers.`;
    case "spot_check":
      return `A person checks one in every ${reason.every} clean runs in this population, to see the checks still catch what they should. This is one; nothing in the offer caused it, and there's nothing to fix.`;
    case "chain":
      return `This run is linked to ${reason.runs.length === 1 ? "a run" : "runs"} not ready to settle (${reason.runs.join(", ")}), waiting for a person or for their agent, so it waits for them and they settle together. Nothing in the offer caused it, and there's nothing to fix.`;
    case "refilled":
      return `A person corrected ${reason.fields.join(", ")} in upstream ${reason.runs.length === 1 ? "run" : "runs"} ${reason.runs.join(", ")}, which this run's input reads, so the input was filled again and your latest offer may no longer fit it. The run is open for you again: get_run gives the new input and upstream values, cited by the same source ids; offer again where they change your work, then submit. The runs linked to it wait for your submit.`;
  }
}

/** A finding can sit at several dotted paths, as one check covering two fields does. */
function path(reason: Extract<Reason, { kind: "blocker" | "flag" | "revise" }>): string {
  return reason.finding.path.join(", ");
}
