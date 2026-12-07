import type { Reason, Rung, StoredEventOf } from "../ledger/index.ts";
import { routeOf, type SubmitMode } from "./route.ts";

type RecordedValidation = StoredEventOf<"offer_made">["validation"];

export interface SubmitContext {
  readonly mode: SubmitMode;
  readonly rung: Rung;
  /** Blocked submits the run has had before this one. */
  readonly blockedSubmits: number;
  readonly limit: number;
  /**
   * At auto, one clean run in every `every` still goes to a person. `cleanBefore` counts the
   * population's clean submits at auto before this one, as `isCleanSubmitAtAuto` reads them;
   * at assist it's never read.
   */
  readonly spotCheck: { readonly every: number; readonly cleanBefore: number };
}

export interface SubmitDecision {
  readonly result: "blocked" | "review" | "settled";
  readonly reasons: readonly Reason[];
  /** Blocked submits counting this one. */
  readonly blockedSubmits: number;
}

/**
 * The submit rules over one draft's validation. A draft with a blocker, or with a gap when the
 * agent says it's complete, is blocked, until the blocked submit that reaches the run's limit
 * suspends it for exhaustion and sends it to a person instead. Otherwise it waits for a person
 * on any flag, on a submit as is, or at assist. A run none of those apply to is clean, which
 * happens only at auto: it settles, unless it's the population's Nth clean run at auto, which
 * goes to a person as a spot check. Every reason that applies is returned on its own, so the
 * case records them all; info findings never route a run.
 */
export function decideSubmit(
  validation: RecordedValidation,
  { mode, rung, blockedSubmits, limit, spotCheck }: SubmitContext,
): SubmitDecision {
  const route = routeOf({ ...validation, unchecked: [], judged: [] }, mode);
  const missing: Reason[] =
    validation.missing.length > 0 ? [{ kind: "missing", fields: [...validation.missing] }] : [];
  if (route === "blocked") {
    const reasons = [...findingReasons(validation, "blocker"), ...missing];
    const count = blockedSubmits + 1;
    // Only blocked submits count: an agent that keeps offering to clear its blockers is
    // working, but one that keeps submitting over them has stopped making progress.
    if (count < limit) return { result: "blocked", reasons, blockedSubmits: count };
    return {
      result: "review",
      reasons: [...reasons, { kind: "exhausted", blockedSubmits: count, limit }],
      blockedSubmits: count,
    };
  }
  const reasons: Reason[] = [
    ...findingReasons(validation, "flag"),
    ...missing,
    ...(mode === "as_is" ? [{ kind: "as_is" as const }] : []),
    ...(rung === "assist" ? [{ kind: "assist" as const }] : []),
  ];
  if (reasons.length > 0) return { result: "review", reasons, blockedSubmits };
  // Picked by count rather than by chance or by the clock, so the same ledger always names the
  // same runs as spot checks.
  if ((spotCheck.cleanBefore + 1) % spotCheck.every === 0) {
    const reason: Reason = { kind: "spot_check", every: spotCheck.every };
    return { result: "review", reasons: [reason], blockedSubmits };
  }
  return { result: "settled", reasons, blockedSubmits };
}

/**
 * A clean submit at auto: one that settled the run by itself, or one sent to a person only as a
 * spot check. Neither can happen at assist, where every submit carries the assist reason, so
 * the submits alone say which were made at auto, with no need to replay the decisions.
 */
export function isCleanSubmitAtAuto(event: StoredEventOf<"submitted">): boolean {
  return event.result === "settled" || event.reasons.some((reason) => reason.kind === "spot_check");
}

function findingReasons(
  validation: RecordedValidation,
  severity: "blocker" | "flag",
): Extract<Reason, { kind: "blocker" | "flag" }>[] {
  return validation.findings
    .filter((finding) => finding.severity === severity)
    .map((finding) => ({ kind: severity, finding }));
}
