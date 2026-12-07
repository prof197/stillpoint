import { type AnyContract, BUILTIN_CHECKS, type Field, judgedFields } from "../contract/index.ts";

export interface Coverage {
  /** For each field, in contract order, the ids of the checks covering it, built-ins first. */
  readonly fields: Readonly<Record<string, readonly string[]>>;
  /** Fields neither a check covers nor a judgment question reads, in contract order. */
  readonly unchecked: readonly string[];
  /** Fields a judgment question reads, in contract order, whether or not a check covers them. */
  readonly judged: readonly string[];
}

/**
 * Which checks cover each field, as declared, and which fields the judgment reads. Of the built-ins only extracted_matches_source
 * counts: it compares the value with its source, while the citation checks only ask that
 * something is cited and so say nothing about whether the value is right.
 */
export function coverage(contract: AnyContract): Coverage {
  const fields = Object.entries(contract.fields).map(([name, field]): [string, string[]] => [
    name,
    [
      ...(holdsExtracted(field) ? [BUILTIN_CHECKS.extractedMatchesSource.id] : []),
      ...contract.checks.filter((check) => check.covers.includes(name)).map((check) => check.id),
    ],
  ]);
  const judged = judgedFields(contract);
  return {
    fields: Object.fromEntries(fields),
    unchecked: fields
      .filter(([name, ids]) => ids.length === 0 && !judged.includes(name))
      .map(([name]) => name),
    judged,
  };
}

function holdsExtracted(field: Field): boolean {
  return field.kind === "list"
    ? Object.values(field.parts).some((part) => part.kind === "extracted")
    : field.kind === "extracted";
}
