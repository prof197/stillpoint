import { describe, expect, it } from "vitest";
import type { Reason } from "../ledger/index.ts";
import { explainedReasonSchema } from "./api.ts";
import { explainReason } from "./reasons.ts";

const finding = (severity: "blocker" | "flag", path: string[]) => ({
  checkId: "total_matches_order",
  checkKind: "contract" as const,
  severity,
  path,
  message: "The order's total is 3000.",
});

describe("explainReason", () => {
  it.each<[Reason, string]>([
    [
      { kind: "blocker", finding: finding("blocker", ["total"]) },
      "total_matches_order blocks the submit at total: The order's total is 3000.",
    ],
    [
      { kind: "flag", finding: finding("flag", ["lines.0.qty"]) },
      "total_matches_order flagged lines.0.qty for a person to look at: The order's total is 3000.",
    ],
    [
      { kind: "blocker", finding: finding("blocker", ["total", "lines.0.qty"]) },
      "total_matches_order blocks the submit at total, lines.0.qty: The order's total is 3000.",
    ],
    [{ kind: "missing", fields: ["total", "tags"] }, "No value yet for total, tags."],
    [{ kind: "as_is" }, "Submitted as_is, so a person reviews the run whatever the checks found."],
    [
      { kind: "assist" },
      "A person reviews every run in this population for now, however clean: runs of this contract version from the same client or fulfiller. Nothing in the offer caused it, and there's nothing to fix.",
    ],
    [
      { kind: "exhausted", blockedSubmits: 3, limit: 3 },
      "The run reached its limit of 3 blocked submits, so it went to a person as it stands and takes no more offers.",
    ],
  ])("says what %o means", (reason, message) => {
    const explained = explainReason(reason);
    expect(explained).toEqual({ ...reason, message });
    expect(explainedReasonSchema.parse(explained)).toEqual(explained);
  });

  it("refuses a reason without its sentence", () => {
    expect(explainedReasonSchema.safeParse({ kind: "assist" }).success).toBe(false);
  });
});
