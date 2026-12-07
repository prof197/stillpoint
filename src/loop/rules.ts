import type { Reason, Rung, StoredEventOf, StoredFinding } from "../ledger/index.ts";
import type { SubmitMode } from "./route.ts";

type RecordedValidation = StoredEventOf<"offer_made">["validation"];

/**
 * What the judgment made of the draft at this submit: its findings, info included, or the error
 * that kept it from answering. Undefined when the contract has none or the draft never reached
 * it: a blocker or a gap stopped it first.
 */
export type SubmitJudgment =
  | { readonly ok: true; readonly findings: readonly StoredFinding[] }
  | { readonly ok: false; readonly error: string }
  | undefined;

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
  /** Every flag the run revised against at earlier submits, oldest first; empty if none. */
  readonly revised: readonly StoredFinding[];
}

export interface SubmitDecision {
  readonly result: "blocked" | "review" | "settled";
  readonly reasons: readonly Reason[];
  /** Blocked submits counting this one. */
  readonly blockedSubmits: number;
}

/**
 * The submit rules over one draft's validation and its judgment. A draft goes back to the agent
 * on a blocker, on a flag the agent may revise against (a check's or the judgment's), or on a
 * gap when the agent says it's complete, until the blocked submit that reaches the run's limit
 * suspends it for exhaustion and sends it to a person instead. Otherwise it waits for a person
 * on any other flag, on a judgment that couldn't answer, on a run that revised against a flag
 * earlier, on a submit as is, or at assist. A run none of those apply to is clean, which
 * happens only at auto: it settles, unless it's the population's Nth clean run at auto, which
 * goes to a person as a spot check. Every reason that applies is returned on its own, so the
 * case records them all; info findings never route a run.
 *
 * On a submit that goes back, the reasons are its blockers, its revisable flags and its gaps,
 * not the flags the agent may not revise against: those don't send work back, and they fire
 * again at the next submit if they still apply, where they send it to a person. A judgment
 * that couldn't answer is likewise a reason only when the work goes to a person: at once, or
 * when the submit exhausts the run.
 */
export function decideSubmit(
  validation: RecordedValidation,
  judgment: SubmitJudgment,
  { mode, rung, blockedSubmits, limit, spotCheck, revised }: SubmitContext,
): SubmitDecision {
  const findings = [...validation.findings, ...(judgment?.ok === true ? judgment.findings : [])];
  const missing: Reason[] =
    validation.missing.length > 0 ? [{ kind: "missing", fields: [...validation.missing] }] : [];
  // Once a run has revised against a flag, a person sees what fired and what changed before it
  // settles, at any rung: an agent that rewrote work until a flag went quiet may have fixed it
  // or may have only learned what the flag doesn't see.
  const revisedReason: Reason[] =
    revised.length > 0 ? [{ kind: "revised", findings: [...revised] }] : [];
  const failedReason: Reason[] =
    judgment?.ok === false ? [{ kind: "judgment_failed", error: judgment.error }] : [];

  const backToAgent: Reason[] = [
    ...findings
      .filter((finding) => finding.severity === "blocker")
      .map((finding) => ({ kind: "blocker" as const, finding })),
    ...findings.filter(isRevisable).map((finding) => ({ kind: "revise" as const, finding })),
  ];
  if (backToAgent.length > 0 || (validation.missing.length > 0 && mode === "complete")) {
    const reasons = [...backToAgent, ...missing];
    const count = blockedSubmits + 1;
    // Only blocked submits count: an agent that keeps offering to clear its blockers is
    // working, but one that keeps submitting over them has stopped making progress.
    if (count < limit) return { result: "blocked", reasons, blockedSubmits: count };
    return {
      result: "review",
      reasons: [
        ...reasons,
        ...failedReason,
        ...revisedReason,
        { kind: "exhausted", blockedSubmits: count, limit },
      ],
      blockedSubmits: count,
    };
  }
  const reasons: Reason[] = [
    ...findings
      .filter((finding) => finding.severity === "flag")
      .map((finding) => ({ kind: "flag" as const, finding })),
    ...missing,
    ...failedReason,
    ...revisedReason,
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
 * A clean submit at auto: one that settled the run by itself, one sent to a person only as a
 * spot check, or one held only to settle with its chain. None can happen at assist, where every
 * submit carries the assist reason, nor on a run that revised against a flag, where every later
 * submit carries the revised reason, so the submits alone say which were clean at auto, with no
 * need to replay the decisions.
 */
export function isCleanSubmitAtAuto(event: StoredEventOf<"submitted">): boolean {
  return (
    event.result === "settled" ||
    event.reasons.some((reason) => reason.kind === "spot_check") ||
    (event.result === "review" &&
      event.reasons.length > 0 &&
      event.reasons.every((reason) => reason.kind === "chain"))
  );
}

/** A flag the agent may revise against goes back to it like a blocker. */
function isRevisable(finding: StoredFinding): boolean {
  return finding.severity === "flag" && finding.revise === true;
}
