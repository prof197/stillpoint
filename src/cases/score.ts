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
  /**
   * No blocker or flag fired at a scored field, and no scored field was missing. Info findings
   * don't object, and neither do findings only at unscored fields: the cell is about the fields
   * whose right values are known.
   */
  readonly checksPass: boolean;
  /** Every scored field matched its right value exactly. */
  readonly valueRight: boolean;
  /** Scored fields that were wrong or missing, in name order. */
  readonly wrongFields: readonly string[];
  /**
   * Fields with no right value to score against, such as a letter no one can know word for
   * word, in name order. They count neither as right nor as wrong.
   */
  readonly unscored: readonly string[];
  /** The blockers and flags at scored fields: what objected, for the cell. */
  readonly objections: readonly RecordedFinding[];
  /** Every field the offer left out, scored or not. */
  readonly missing: readonly string[];
}

/**
 * Scores a case's agent offer against the values known to be right for its input. The fields in
 * `right` are scored; every other field of the contract is unscored and doesn't touch the cell.
 */
export function scoreCase(
  contract: AnyContract,
  labeled: LabeledCase,
  right: Readonly<Record<string, unknown>>,
): CaseScore {
  const validation = judgeCase(contract, labeled);
  const fields = Object.keys(contract.fields);
  const scored = new Set(fields.filter((field) => Object.hasOwn(right, field)));
  const unscored = fields.filter((field) => !scored.has(field)).sort();
  const topOf = (path: string) => path.split(".")[0] ?? path;
  const objections = validation.findings.filter(
    (finding) =>
      finding.severity !== "info" && finding.path.some((path) => scored.has(topOf(path))),
  );
  const checksPass =
    objections.length === 0 && !validation.missing.some((field) => scored.has(field));
  const values = labeled.agentValues;
  const wrongFields = [...scored]
    .filter(
      (field) =>
        !Object.hasOwn(values, field) ||
        canonicalJson(values[field]) !== canonicalJson(right[field]),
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
  return {
    cell,
    checksPass,
    valueRight,
    wrongFields,
    unscored,
    objections,
    missing: validation.missing,
  };
}
