import { type AnyContract, BUILTIN_CHECKS, type Field } from "../contract/index.ts";

export interface Coverage {
  /** For each field, in contract order, the ids of the checks covering it, built-ins first. */
  readonly fields: Readonly<Record<string, readonly string[]>>;
  /** Fields no check covers, in contract order. */
  readonly unchecked: readonly string[];
}

/**
 * Which checks cover each field, as declared. Of the built-ins only extracted_matches_source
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
  return {
    fields: Object.fromEntries(fields),
    unchecked: fields.filter(([, ids]) => ids.length === 0).map(([name]) => name),
  };
}

function holdsExtracted(field: Field): boolean {
  return field.kind === "list"
    ? Object.values(field.parts).some((part) => part.kind === "extracted")
    : field.kind === "extracted";
}
