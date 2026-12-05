import type { RecordedFinding, Route, Validation } from "../contract/index.ts";

export type SubmitMode = "complete" | "as_is";

/**
 * Where a submit goes on its validation alone, as it would at a rung where clean runs settle:
 * blocked on any blocker, or on a missing field when the agent says it's complete; review on
 * any flag, or when the agent submits as is; settled otherwise. The submit rules add what the
 * validation can't see: the population's rung and the run's blocked-submit limit.
 */
export function routeOf(validation: Validation, mode: SubmitMode): Route {
  const has = (severity: RecordedFinding["severity"]) =>
    validation.findings.some((finding) => finding.severity === severity);
  if (has("blocker") || (validation.missing.length > 0 && mode === "complete")) return "blocked";
  if (has("flag") || mode === "as_is") return "review";
  return "settled";
}
