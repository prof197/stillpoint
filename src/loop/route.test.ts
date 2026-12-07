import { describe, expect, it } from "vitest";
import type { Validation } from "../contract/index.ts";
import { routeOf } from "./route.ts";

describe("routeOf", () => {
  const validation = (findings: Validation["findings"], missing: string[] = []): Validation => ({
    outcome: "valid",
    findings,
    missing,
    unchecked: [],
    judged: [],
  });
  const finding = (severity: "blocker" | "flag" | "info") => ({
    checkId: "c",
    checkKind: "contract" as const,
    severity,
    path: ["f"],
    message: "m",
  });

  it.each([
    ["a clean complete submit", validation([]), "complete", "settled"],
    ["an info finding", validation([finding("info")]), "complete", "settled"],
    ["a clean submit as is", validation([]), "as_is", "review"],
    ["a flag", validation([finding("flag")]), "complete", "review"],
    ["a blocker", validation([finding("blocker")]), "complete", "blocked"],
    ["a blocker submitted as is", validation([finding("blocker")]), "as_is", "blocked"],
    ["a missing field submitted complete", validation([], ["f"]), "complete", "blocked"],
    ["a missing field submitted as is", validation([], ["f"]), "as_is", "review"],
    ["a flag and a blocker", validation([finding("flag"), finding("blocker")]), "as_is", "blocked"],
    ["a revisable flag", validation([{ ...finding("flag"), revise: true }]), "complete", "blocked"],
    [
      "a revisable flag as is",
      validation([{ ...finding("flag"), revise: true }]),
      "as_is",
      "blocked",
    ],
  ] as const)("routes %s", (_name, v, mode, route) => {
    expect(routeOf(v, mode)).toBe(route);
  });
});
