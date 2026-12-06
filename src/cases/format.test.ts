import { describe, expect, it } from "vitest";
import { agentEvalInputSchema, caseFileName, filingSchema, isWaiting } from "./format.ts";

const person = { kind: "person", name: "reviewer-one" } as const;
const at = "2026-08-02T09:00:00Z";

describe("the case formats", () => {
  it("names a case file by its run and review", () => {
    expect(caseFileName({ runId: "run-001", reviewSeq: 6 })).toBe("run-001.6.json");
  });

  it("files a correction in one of three places, always by a person", () => {
    expect(
      filingSchema.parse({ as: "check_eval", check: "receipts_sum", by: person, at }),
    ).toBeTruthy();
    expect(filingSchema.parse({ as: "agent_eval", by: person, at, note: "Misread" })).toBeTruthy();
    expect(filingSchema.safeParse({ as: "cant_check", fields: [], by: person, at }).success).toBe(
      false,
    );
    const automated = { kind: "automated", name: "known-values" };
    expect(filingSchema.safeParse({ as: "agent_eval", by: automated, at }).success).toBe(false);
  });

  it("keeps a correction waiting until it's filed", () => {
    const correction = { action: "correct", changedFields: ["total"] };
    const file = (labeled: object, filing?: object) =>
      ({ case: labeled, ...(filing && { filing }) }) as Parameters<typeof isWaiting>[0];
    expect(isWaiting(file(correction))).toBe(true);
    expect(isWaiting(file(correction, { as: "agent_eval", by: person, at }))).toBe(false);
    expect(isWaiting(file({ action: "approve", changedFields: [] }))).toBe(false);
    expect(isWaiting(file({ action: "correct", changedFields: [] }))).toBe(false);
  });

  it("reads an agent-eval input whose id can name a file", () => {
    const input = {
      contract: "expense_split",
      id: "trip-001",
      input: { tripId: "trip-001" },
      right: { payer: "alpha" },
      from: { kind: "hand_written" },
    };
    expect(agentEvalInputSchema.parse(input)).toEqual(input);
    expect(agentEvalInputSchema.safeParse({ ...input, id: "../x" }).success).toBe(false);
  });
});
