import type { Outcome, RecordedFinding, Validate } from "../contract/index.ts";
import { builtinChecks } from "./builtins.ts";
import { contractChecks } from "./contract-checks.ts";
import { coverage } from "./coverage.ts";
import { schemaStage } from "./schema-stage.ts";

/**
 * The fixed stages: schema, then the built-ins on the fields present, then, on a complete offer,
 * the contract's checks. A schema blocker stops everything after it, because the later stages
 * read parsed values and there are none to read; a missing field only holds back the contract
 * checks, which are typed against every field.
 */
export const validate: Validate = (contract, offer, run) => {
  const { unchecked } = coverage(contract);
  const schema = schemaStage(contract, offer);
  if (schema.findings.length > 0) {
    return { outcome: "invalid", findings: schema.findings, missing: schema.missing, unchecked };
  }
  const findings = builtinChecks(contract, schema.values, offer.citations, run.sources);
  if (schema.missing.length === 0) findings.push(...contractChecks(contract, schema.values, run));
  return {
    outcome: outcomeOf(findings, schema.missing),
    findings,
    missing: schema.missing,
    unchecked,
  };
};

/**
 * Blockers decide first, then gaps. Flags and info never change the outcome: flags route a run
 * to a person at submit, and info is only recorded.
 */
export function outcomeOf(
  findings: readonly RecordedFinding[],
  missing: readonly string[],
): Outcome {
  if (findings.some((finding) => finding.severity === "blocker")) return "invalid";
  return missing.length > 0 ? "incomplete" : "valid";
}
