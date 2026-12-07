import { describe, expect, it } from "vitest";
import { firstTry, secondTry, toolSchema, unchecked } from "./quickstart.ts";

describe("the quickstart", () => {
  it("blocks the first offer for its missing statement, naming the check and its kind", () => {
    expect(firstTry.outcome).toBe("invalid");
    expect(firstTry.findings).toEqual([
      {
        checkId: "goods_or_services_statement",
        checkKind: "contract",
        severity: "blocker",
        path: ["letter", "goodsCents"],
        message: "Say that the donor received no goods or services for the gift.",
      },
    ]);
  });

  it("accepts the second", () => {
    expect(secondTry).toEqual({
      outcome: "valid",
      findings: [],
      missing: [],
      unchecked: [],
      // Validated without answers, so the judgment didn't run, but the letter is still its.
      judged: ["letter"],
    });
  });

  it("produces the offer tool's schema and reports no unchecked field", () => {
    expect(Object.keys(toolSchema.properties ?? {})).toEqual(["values", "citations"]);
    expect(unchecked).toEqual([]);
  });
});
