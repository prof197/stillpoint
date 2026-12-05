import type { Reason, Rung, StoredEventOf } from "../ledger/index.ts";
import { routeOf, type SubmitMode } from "./route.ts";

type RecordedValidation = StoredEventOf<"offer_made">["validation"];

export interface SubmitDecision {
  readonly result: "blocked" | "review" | "settled";
  readonly reasons: readonly Reason[];
}

/**
 * The submit rules over one draft's validation. A draft with a blocker, or with a gap when the
 * agent says it's complete, is blocked. Otherwise it waits for a person on any flag, on a submit
 * as is, or at assist, and settles only when none of those apply. Every reason that applies is
 * returned on its own, so the case records them all; info findings never route a run.
 */
export function decideSubmit(
  validation: RecordedValidation,
  mode: SubmitMode,
  rung: Rung,
): SubmitDecision {
  const route = routeOf({ ...validation, unchecked: [] }, mode);
  const missing: Reason[] =
    validation.missing.length > 0 ? [{ kind: "missing", fields: [...validation.missing] }] : [];
  if (route === "blocked") {
    return { result: "blocked", reasons: [...findingReasons(validation, "blocker"), ...missing] };
  }
  const reasons: Reason[] = [
    ...findingReasons(validation, "flag"),
    ...missing,
    ...(mode === "as_is" ? [{ kind: "as_is" as const }] : []),
    ...(rung === "assist" ? [{ kind: "assist" as const }] : []),
  ];
  return { result: reasons.length > 0 ? "review" : "settled", reasons };
}

function findingReasons(
  validation: RecordedValidation,
  severity: "blocker" | "flag",
): Extract<Reason, { kind: "blocker" | "flag" }>[] {
  return validation.findings
    .filter((finding) => finding.severity === severity)
    .map((finding) => ({ kind: severity, finding }));
}
