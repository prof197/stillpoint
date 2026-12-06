import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted } from "../contract/index.ts";
import { type LabeledCase, labeledCaseSchema } from "../ledger/index.ts";
import { judgeCase, scoreCase } from "./score.ts";

const contract = defineContract({
  name: "toy_quote",
  version: 1,
  source: import.meta.url,
  description: "A quote for one job.",
  input: z.object({ jobId: z.string() }),
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int().nonnegative()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "total_is_round",
      severity: "blocker",
      covers: ["total"],
      run: (v) => (v.total % 100 === 0 ? [] : [{ path: "total", message: "Round to 100" }]),
    },
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Too long" }]),
    },
    {
      id: "note_mentions_customer",
      severity: "info",
      covers: ["note", "customer"],
      run: (v) =>
        v.note.includes(v.customer) ? [] : [{ path: "note", message: "Doesn't name them" }],
    },
  ],
});

const right = { customer: "Customer 1", total: 300 };

/** A case approved by the known-values reviewer, the agent having offered `values`. */
function caseOf(values: Record<string, unknown>): LabeledCase {
  return labeledCaseSchema.parse({
    runId: "run-001",
    population: "toy_quote@1",
    contract: { name: "toy_quote", version: 1 },
    input: { jobId: "job-001" },
    startedAt: "2026-03-01T09:00:00Z",
    lookups: [
      {
        lookup: "get_job",
        args: { jobId: "job-001" },
        result: {
          ok: true,
          sourceId: "s1",
          content: { customer: "Customer 1" },
          contentHash: "0".repeat(64),
        },
      },
      { lookup: "get_job", args: { jobId: "job-404" }, result: { ok: false, error: "No job" } },
    ],
    reviewSeq: 4,
    reviewedAt: "2026-03-01T09:05:00Z",
    agentOfferSeq: 3,
    agentValues: values,
    agentCitations: {
      customer: [{ source: "s1", at: "customer" }],
      total: [{ source: "s1" }],
      note: [{ source: "n1" }],
    },
    supplied: [{ sourceId: "n1", content: "Quoted by phone." }],
    changedFields: [],
    action: "approve",
    reviewer: { kind: "automated", name: "known-values" },
    verdicts: [],
    changes: [],
  });
}

describe("judging a case again", () => {
  it("validates the agent's offer against the lookups and text the case recorded", () => {
    const validation = judgeCase(
      contract,
      caseOf({ customer: "Customer 1", total: 300, note: "Hi" }),
    );
    expect(validation.outcome).toBe("valid");
    expect(validation.findings.map((finding) => finding.checkId)).toEqual([
      "note_mentions_customer",
    ]);
  });

  it("blocks an extracted value the recorded source doesn't hold", () => {
    const validation = judgeCase(
      contract,
      caseOf({ customer: "Customer 2", total: 300, note: "" }),
    );
    expect(validation.outcome).toBe("invalid");
    expect(validation.findings[0]?.path).toEqual(["customer"]);
  });

  it("refuses a case of another contract", () => {
    const other = { ...caseOf({}), contract: { name: "toy_other", version: 1 } };
    expect(() => judgeCase(contract, other)).toThrow(/fills toy_other, not toy_quote/);
  });
});

describe("the four cells", () => {
  const note = "For Customer 1";

  it("is good when the checks pass right values, leaving free text unscored", () => {
    const score = scoreCase(contract, caseOf({ ...right, note }), right);
    expect(score).toMatchObject({ cell: "good", checksPass: true, valueRight: true });
    expect(score.wrongFields).toEqual([]);
    expect(score.unscored).toEqual(["note"]);
  });

  it("is wrong but valid when the checks pass a wrong value", () => {
    const score = scoreCase(contract, caseOf({ ...right, total: 400, note }), right);
    expect(score).toMatchObject({ cell: "wrong_but_valid", wrongFields: ["total"] });
  });

  it("is a false alarm when a check objects to a right scored value", () => {
    // A total that isn't a round hundred is right for this input, and the rounding check blocks it.
    const odd = { ...right, total: 1050 };
    const score = scoreCase(contract, caseOf({ ...odd, note }), odd);
    expect(score.cell).toBe("false_alarm");
    expect(score.objections.map((finding) => finding.checkId)).toEqual(["total_is_round"]);
  });

  it("is caught when the checks object to a wrong value", () => {
    expect(scoreCase(contract, caseOf({ ...right, total: 310, note }), right).cell).toBe("caught");
  });

  it("leaves a finding or a gap only at an unscored field out of the cell", () => {
    const flagged = scoreCase(
      contract,
      caseOf({ ...right, note: `${note}, see you soon!` }),
      right,
    );
    expect(flagged).toMatchObject({ cell: "good", objections: [] });
    const gap = scoreCase(contract, caseOf({ ...right }), right);
    expect(gap).toMatchObject({ cell: "good", missing: ["note"], wrongFields: [] });
  });

  it("counts a scored field left out as wrong and as an objection", () => {
    const { total: _, ...partial } = right;
    const score = scoreCase(contract, caseOf({ ...partial, note }), right);
    expect(score).toMatchObject({ cell: "caught", wrongFields: ["total"], missing: ["total"] });
  });
});
