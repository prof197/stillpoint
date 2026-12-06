import type { AgentEvalInput, CaseFile } from "./format.ts";

/**
 * The agent-eval input a case adds, if any: a run a person approved, whose settled values are
 * right as they stand, or a correction a person filed as an agent eval, whose settled values
 * are the right ones. An automated reviewer's approval adds nothing, since it only confirms
 * values an input already held. `freeText` names the fields no one can know word for word, such
 * as a letter, which the input leaves to the checks.
 */
export function inputFromCase(
  file: CaseFile,
  options: { readonly freeText: readonly string[] },
): AgentEvalInput | undefined {
  const labeled = file.case;
  const approved = labeled.action === "approve" && labeled.reviewer.kind === "person";
  const filedAsAgentEval = file.filing?.as === "agent_eval";
  if (!(approved || filedAsAgentEval) || labeled.acceptedValues === undefined) return undefined;
  const right = Object.fromEntries(
    Object.entries(labeled.acceptedValues).filter(([field]) => !options.freeText.includes(field)),
  );
  return {
    contract: labeled.contract.name,
    id: `case-${labeled.runId}.${labeled.reviewSeq}`,
    input: labeled.input,
    right,
    from: { kind: "case", runId: labeled.runId, reviewSeq: labeled.reviewSeq },
  };
}
