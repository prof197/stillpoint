import {
  type AnyContract,
  canonicalJson,
  type RecordedFinding,
  type Source,
  type Validation,
} from "../contract/index.ts";
import type { LabeledCase } from "../ledger/index.ts";
import { validate } from "../validate/index.ts";

/**
 * A case's offer judged again by the contract as it stands now, against the context the case
 * recorded: its input, its start, its lookup results and the text the agent supplied. The same
 * case under the same checks always gives the same validation, so a change in the result means
 * a check changed.
 */
export function judgeCase(contract: AnyContract, labeled: LabeledCase): Validation {
  if (labeled.contract.name !== contract.name) {
    throw new Error(
      `Case ${labeled.runId}.${labeled.reviewSeq} fills ${labeled.contract.name}, not ${contract.name}`,
    );
  }
  const sources: Source[] = [
    ...labeled.lookups.flatMap(({ lookup, args, result }): Source[] =>
      result.ok
        ? [{ id: result.sourceId, kind: "lookup", lookup, args, content: result.content }]
        : [],
    ),
    ...labeled.supplied.map(
      ({ sourceId, content }): Source => ({ id: sourceId, kind: "supplied", content }),
    ),
  ];
  return validate(
    contract,
    { values: labeled.agentValues, citations: labeled.agentCitations },
    { input: contract.input.parse(labeled.input), startedAt: labeled.startedAt, sources },
  );
}

/**
 * The four cells an agent-eval case falls in: whether the checks passed the agent's offer, and
 * whether its values were right. Wrong but valid is the one that matters, since it's what the
 * checks can't tell from right.
 */
export type Cell = "good" | "wrong_but_valid" | "false_alarm" | "caught";

export interface CaseScore {
  readonly cell: Cell;
  /** No blocker or flag fired and no field was missing. Info findings don't object. */
  readonly checksPass: boolean;
  /** Every field in `right` matched exactly, and every other field was there. */
  readonly valueRight: boolean;
  /** Fields that were wrong or missing, in name order. */
  readonly wrongFields: readonly string[];
  /** The blockers and flags that objected. */
  readonly objections: readonly RecordedFinding[];
  readonly missing: readonly string[];
}

/** Scores a case's agent offer against the values known to be right for its input. */
export function scoreCase(
  contract: AnyContract,
  labeled: LabeledCase,
  right: Readonly<Record<string, unknown>>,
): CaseScore {
  const validation = judgeCase(contract, labeled);
  const objections = validation.findings.filter((finding) => finding.severity !== "info");
  const checksPass = objections.length === 0 && validation.missing.length === 0;
  const values = labeled.agentValues;
  const wrongFields = Object.keys(contract.fields)
    .filter((field) =>
      Object.hasOwn(right, field)
        ? !Object.hasOwn(values, field) ||
          canonicalJson(values[field]) !== canonicalJson(right[field])
        : !Object.hasOwn(values, field),
    )
    .sort();
  const valueRight = wrongFields.length === 0;
  const cell: Cell = checksPass
    ? valueRight
      ? "good"
      : "wrong_but_valid"
    : valueRight
      ? "false_alarm"
      : "caught";
  return { cell, checksPass, valueRight, wrongFields, objections, missing: validation.missing };
}
