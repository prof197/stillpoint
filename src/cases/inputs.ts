import { type Citations, canonicalJson } from "../contract/index.ts";
import type { AgentEvalInput, CaseFile, ListMatch } from "./format.ts";

/**
 * The agent-eval input a case adds, if any: a run a person approved, whose settled values are
 * right as they stand, or a correction a person filed as an agent eval, whose settled values
 * are the right ones. An automated reviewer's approval adds nothing, since it only confirms
 * values an input already held. `freeText` names what no one can know word for word, which the
 * input leaves unscored: whole fields, such as a letter, and parts of a list's items, such as
 * `items.task`. `match` says how a scored list's items pair with the right ones.
 *
 * A list paired by where a part is cited needs each right item's places, which a case holds as
 * citations: each settled item takes the places its part is cited at in the settled offer, as
 * a person's correction cites them, or else in the agent's equal item. A settled item cited
 * nowhere, as a correction may add without a citation, is refused, since only a person can say
 * which lines it comes from.
 */
export function inputFromCase(
  file: CaseFile,
  options: {
    readonly freeText: readonly string[];
    readonly match?: Readonly<Record<string, ListMatch>>;
  },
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
  const match = Object.fromEntries(
    Object.entries(options.match ?? {}).filter(([field]) => Object.hasOwn(right, field)),
  );
  for (const [field, rule] of Object.entries(match)) {
    if (rule.by !== "cited") continue;
    const settled = right[field];
    const offered = labeled.agentValues[field];
    const sourceIds = new Set(
      labeled.lookups.flatMap(({ lookup, result }) =>
        result.ok && lookup === rule.lookup ? [result.sourceId] : [],
      ),
    );
    const placesIn = (citations: Citations | undefined, index: number) =>
      (citations?.[`${field}.${index}.${rule.part}`] ?? []).flatMap((citation) =>
        citation.at !== undefined && sourceIds.has(citation.source) ? [citation.at] : [],
      );
    right[field] = (Array.isArray(settled) ? settled : []).map((item, index) => {
      const agentIndex = equalItem(offered, item, index);
      const settledAt = placesIn(labeled.acceptedCitations, index);
      const at =
        settledAt.length > 0 || agentIndex === undefined
          ? settledAt
          : placesIn(labeled.agentCitations, agentIndex);
      if (at.length === 0 || item === null || typeof item !== "object" || Array.isArray(item)) {
        throw new Error(
          `Case ${labeled.runId}.${labeled.reviewSeq}: ${field}.${index} has no ${rule.part} cited in ${rule.lookup} to pair by; cite it in the correction or write its input by hand`,
        );
      }
      return { ...item, at };
    });
  }
  return {
    contract: labeled.contract.name,
    id: `case-${labeled.runId}.${labeled.reviewSeq}`,
    input: labeled.input,
    right,
    ...(unscoredParts.length > 0 && { unscoredParts }),
    ...(Object.keys(match).length > 0 && { match }),
    from: { kind: "case", runId: labeled.runId, reviewSeq: labeled.reviewSeq },
  };
}

/** The agent's item equal to a settled one: at the same place if it's there, else anywhere. */
function equalItem(offered: unknown, item: unknown, index: number): number | undefined {
  if (!Array.isArray(offered)) return undefined;
  const same = (candidate: unknown) => canonicalJson(candidate) === canonicalJson(item);
  if (same(offered[index])) return index;
  const found = offered.findIndex(same);
  return found === -1 ? undefined : found;
}
