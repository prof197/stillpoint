import type { Route, Validation } from "../contract/index.ts";

export type SubmitMode = "complete" | "as_is";

/**
 * Where a submit goes on its validation alone, as it would at a rung where clean runs settle,
 * on a run that hasn't revised against a flag before: blocked on any blocker, on a flag the
 * agent may revise against, or on a missing field when the agent says it's complete; review on
 * any other flag, or when the agent submits as is; settled otherwise. The validation includes
 * the judgment's findings when it was given answers. The submit rules add what the validation
 * can't see: the population's rung, the run's blocked-submit limit, its earlier revisions, and
 * a judgment that couldn't answer.
 */
export function routeOf(validation: Validation, mode: SubmitMode): Route {
  const { findings, missing } = validation;
  const goesBack = findings.some(
    (finding) =>
      finding.severity === "blocker" || (finding.severity === "flag" && finding.revise === true),
  );
  if (goesBack || (missing.length > 0 && mode === "complete")) return "blocked";
  if (findings.some((finding) => finding.severity === "flag") || mode === "as_is") return "review";
  return "settled";
}
