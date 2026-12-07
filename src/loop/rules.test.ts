import { describe, expect, it } from "vitest";
import type { StoredEventOf, StoredFinding } from "../ledger/index.ts";
import { decideSubmit, isCleanSubmitAtAuto, type SubmitContext } from "./rules.ts";

type Validation = StoredEventOf<"offer_made">["validation"];

const finding = (
  severity: StoredFinding["severity"],
  extra: Partial<StoredFinding> = {},
): StoredFinding => ({
  checkId: `c_${severity}`,
  checkKind: "contract",
  severity,
  path: ["f"],
  message: "m",
  ...extra,
});
const revisable = finding("flag", { checkId: "c_revise", revise: true });
const judgedFlag = finding("flag", {
  checkId: "judgment",
  checkKind: "judgment",
  questions: ["warm"],
});
const judgedRevise = { ...judgedFlag, revise: true as const };
const judgedInfo = finding("info", {
  checkId: "judgment",
  checkKind: "judgment",
  questions: ["tone"],
});

const validation = (findings: StoredFinding[] = [], missing: string[] = []): Validation => ({
  outcome: findings.some((f) => f.severity === "blocker")
    ? "invalid"
    : missing.length > 0
      ? "incomplete"
      : "valid",
  findings,
  missing,
});

const AUTO: SubmitContext = {
  mode: "complete",
  rung: "auto",
  blockedSubmits: 0,
  limit: 3,
  spotCheck: { every: 20, cleanBefore: 0 },
  revised: [],
};

describe("decideSubmit with revisable flags", () => {
  it("sends a revisable contract flag back to the agent like a blocker, and counts it", () => {
    expect(decideSubmit(validation([revisable]), undefined, AUTO)).toEqual({
      result: "blocked",
      reasons: [{ kind: "revise", finding: revisable }],
      blockedSubmits: 1,
    });
  });

  it("sends a revisable judgment flag back the same way", () => {
    const judged = { ok: true as const, findings: [judgedRevise] };
    expect(decideSubmit(validation(), judged, AUTO)).toEqual({
      result: "blocked",
      reasons: [{ kind: "revise", finding: judgedRevise }],
      blockedSubmits: 1,
    });
  });

  it("suspends the run at the limit, as blockers do, and shows what it revised before", () => {
    const context = { ...AUTO, blockedSubmits: 2, revised: [judgedRevise] };
    expect(decideSubmit(validation([revisable]), undefined, context)).toEqual({
      result: "review",
      reasons: [
        { kind: "revise", finding: revisable },
        { kind: "revised", findings: [judgedRevise] },
        { kind: "exhausted", blockedSubmits: 3, limit: 3 },
      ],
      blockedSubmits: 3,
    });
  });

  it("lists blockers, then revisable flags, then gaps, and holds other flags back", () => {
    const blocker = finding("blocker");
    const decision = decideSubmit(
      validation([finding("flag"), revisable, blocker], ["g"]),
      undefined,
      AUTO,
    );
    expect(decision.reasons).toEqual([
      { kind: "blocker", finding: blocker },
      { kind: "revise", finding: revisable },
      { kind: "missing", fields: ["g"] },
    ]);
    expect(decision.result).toBe("blocked");
  });

  it("sends a flag the agent may not revise against to a person", () => {
    const judged = { ok: true as const, findings: [judgedFlag] };
    expect(decideSubmit(validation(), judged, AUTO)).toEqual({
      result: "review",
      reasons: [{ kind: "flag", finding: judgedFlag }],
      blockedSubmits: 0,
    });
  });

  it("never routes on info, from a check or the judgment", () => {
    const judged = { ok: true as const, findings: [judgedInfo] };
    expect(decideSubmit(validation([finding("info")]), judged, AUTO)).toEqual({
      result: "settled",
      reasons: [],
      blockedSubmits: 0,
    });
  });
});

describe("decideSubmit after a revision", () => {
  it("sends a clean submit to a person at auto, and it isn't a clean submit at auto", () => {
    const decision = decideSubmit(
      validation(),
      { ok: true, findings: [judgedInfo] },
      {
        ...AUTO,
        revised: [revisable, judgedRevise],
      },
    );
    expect(decision).toEqual({
      result: "review",
      reasons: [{ kind: "revised", findings: [revisable, judgedRevise] }],
      blockedSubmits: 0,
    });
    const submitted: StoredEventOf<"submitted"> = {
      seq: 9,
      type: "submitted",
      runId: "run-001",
      at: "2026-03-01T09:00:00Z",
      by: { kind: "agent" },
      mode: "complete",
      offerSeq: 8,
      result: decision.result,
      reasons: [...decision.reasons],
    };
    expect(isCleanSubmitAtAuto(submitted)).toBe(false);
  });

  it("isn't taken as the population's Nth clean run, so it never stands in for a spot check", () => {
    const decision = decideSubmit(validation(), undefined, {
      ...AUTO,
      spotCheck: { every: 1, cleanBefore: 0 },
      revised: [revisable],
    });
    expect(decision.reasons.map((r) => r.kind)).toEqual(["revised"]);
  });

  it("gives the revised reason beside the others at assist", () => {
    const decision = decideSubmit(validation([finding("flag")]), undefined, {
      ...AUTO,
      rung: "assist",
      mode: "as_is",
      revised: [revisable],
    });
    expect(decision.reasons.map((r) => r.kind)).toEqual(["flag", "revised", "as_is", "assist"]);
  });
});

describe("decideSubmit when the judgment couldn't answer", () => {
  it("sends the run to a person, even a clean one at auto", () => {
    expect(decideSubmit(validation(), { ok: false, error: "No model" }, AUTO)).toEqual({
      result: "review",
      reasons: [{ kind: "judgment_failed", error: "No model" }],
      blockedSubmits: 0,
    });
  });

  it("shows it on a submit that exhausts the run, since that goes to a person", () => {
    const decision = decideSubmit(
      validation([revisable]),
      { ok: false, error: "No model" },
      { ...AUTO, blockedSubmits: 2 },
    );
    expect(decision.reasons.map((r) => r.kind)).toEqual(["revise", "judgment_failed", "exhausted"]);
  });

  it("leaves it out of a submit that goes back to the agent anyway", () => {
    const decision = decideSubmit(validation([revisable]), { ok: false, error: "No model" }, AUTO);
    expect(decision.reasons).toEqual([{ kind: "revise", finding: revisable }]);
  });
});
