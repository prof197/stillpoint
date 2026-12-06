import { describe, expect, it } from "vitest";
import type { CaseFile } from "./format.ts";
import { inputFromCase } from "./inputs.ts";

const person = { kind: "person", name: "reviewer-one" } as const;

function file(overrides: Partial<CaseFile["case"]>, filing?: CaseFile["filing"]): CaseFile {
  return {
    case: {
      runId: "run-001",
      population: "donor_thank_you@1",
      contract: { name: "donor_thank_you", version: 1 },
      input: { giftId: "gift-001" },
      startedAt: "2026-08-01T09:00:00Z",
      lookups: [],
      reviewSeq: 5,
      reviewedAt: "2026-08-01T09:04:00Z",
      agentOfferSeq: 3,
      agentValues: { amountCents: 5000, letter: "Thank you." },
      agentCitations: {},
      supplied: [],
      acceptedValues: { amountCents: 5000, letter: "Thank you." },
      changedFields: [],
      action: "approve",
      reviewer: person,
      verdicts: [],
      changes: [],
      ...overrides,
    },
    ...(filing && { filing }),
  };
}

const freeText = ["letter"];

describe("inputs drawn from cases", () => {
  it("takes a person's approval, leaving free text to the checks", () => {
    expect(inputFromCase(file({}), { freeText })).toEqual({
      contract: "donor_thank_you",
      id: "case-run-001.5",
      input: { giftId: "gift-001" },
      right: { amountCents: 5000 },
      from: { kind: "case", runId: "run-001", reviewSeq: 5 },
    });
  });

  it("takes a correction filed as an agent eval, with the corrected values", () => {
    const corrected = file(
      {
        action: "correct",
        acceptedValues: { amountCents: 2500, letter: "Thanks." },
        changedFields: ["amountCents", "letter"],
      },
      { as: "agent_eval", by: person, at: "2026-08-02T09:00:00Z" },
    );
    expect(inputFromCase(corrected, { freeText })?.right).toEqual({ amountCents: 2500 });
  });

  it("takes nothing from an automated approval, an unfiled correction or a reject", () => {
    const automated = { kind: "automated", name: "known-values" } as const;
    expect(inputFromCase(file({ reviewer: automated }), { freeText })).toBeUndefined();
    expect(inputFromCase(file({ action: "correct" }), { freeText })).toBeUndefined();
    const { acceptedValues: _, ...rejected } = file({ action: "reject" }).case;
    expect(inputFromCase({ case: rejected }, { freeText })).toBeUndefined();
  });
});

describe("inputs drawn from cases with free-text parts", () => {
  it("leaves a list's free-text parts unscored, and drops a part whose list isn't scored", () => {
    const items = [{ owner: "Alpha", task: "Send the plan.", quote: "I'll send it" }];
    const meeting = file({
      contract: { name: "meeting_action_items", version: 1 },
      agentValues: { items },
      acceptedValues: { items },
    });
    expect(
      inputFromCase(meeting, { freeText: ["items.task", "items.quote", "notes.text"] }),
    ).toMatchObject({
      right: { items },
      unscoredParts: ["items.task", "items.quote"],
    });
    expect(inputFromCase(meeting, { freeText: [] })).not.toHaveProperty("unscoredParts");
  });
});
