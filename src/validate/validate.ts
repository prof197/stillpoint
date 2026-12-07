import type { Outcome, RecordedFinding, Validate } from "../contract/index.ts";
import { builtinChecks } from "./builtins.ts";
import { contractChecks } from "./contract-checks.ts";
import { coverage } from "./coverage.ts";
import { judgmentStage } from "./judgment-stage.ts";
import { schemaStage } from "./schema-stage.ts";

/**
 * The fixed stages: schema, then the built-ins on the fields present, then, on a complete offer,
 * the contract's checks, then, given answers, the judgment. A schema blocker stops everything after
 * it, because the later stages read parsed values and there are none to read; a missing field
 * only holds back the contract checks, which are typed against every field. The judgment reads
 * only work nothing blocked, since its answers cost a call and a blocker sends the work back
 * anyway.
 */
export const validate: Validate = (contract, offer, run) => {
  const { unchecked, judged } = coverage(contract);
  const schema = schemaStage(contract, offer);
  if (schema.findings.length > 0) {
    return {
      outcome: "invalid",
      findings: schema.findings,
      missing: schema.missing,
      unchecked,
      judged,
    };
  }
  const findings = builtinChecks(contract, schema.values, offer.citations, run.sources);
  if (schema.missing.length === 0) findings.push(...contractChecks(contract, schema.values, run));
  if (
    run.answers !== undefined &&
    schema.missing.length === 0 &&
    !findings.some((finding) => finding.severity === "blocker")
  ) {
    findings.push(...judgmentStage(contract, schema.values, run.answers));
  }
  return {
    outcome: outcomeOf(findings, schema.missing),
    findings,
    missing: schema.missing,
    unchecked,
    judged,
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
