import type { AgentEvalInput, CaseFile } from "./format.ts";

/**
 * The agent-eval input a case adds, if any: a run a person approved, whose settled values are
 * right as they stand, or a correction a person filed as an agent eval, whose settled values
 * are the right ones. An automated reviewer's approval adds nothing, since it only confirms
 * values an input already held. `freeText` names what no one can know word for word, which the
 * input leaves unscored: whole fields, such as a letter, and parts of a list's items, such as
 * `items.task`.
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
  const unscoredParts = options.freeText.filter(
    (path) => path.includes(".") && Object.hasOwn(right, path.split(".")[0] ?? ""),
  );
  return {
    contract: labeled.contract.name,
    id: `case-${labeled.runId}.${labeled.reviewSeq}`,
    input: labeled.input,
    right,
    ...(unscoredParts.length > 0 && { unscoredParts }),
    from: { kind: "case", runId: labeled.runId, reviewSeq: labeled.reviewSeq },
  };
}
