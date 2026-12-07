import { describe, expectTypeOf, it } from "vitest";
import type {
  AnyContract,
  Offer,
  RecordedFinding,
  RunContext,
  Validate,
  Validation,
} from "./index.ts";

describe("the Validate type", () => {
  it("takes a contract, an offer and a run, and returns the validation", () => {
    expectTypeOf<Validate>().parameters.toEqualTypeOf<[AnyContract, Offer, RunContext]>();
    expectTypeOf<Validate>().returns.toEqualTypeOf<Validation>();
  });

  it("reports the outcome, the findings, the missing, unchecked and judged fields", () => {
    expectTypeOf<Validation>().toEqualTypeOf<{
      readonly outcome: "valid" | "invalid" | "incomplete";
      readonly findings: readonly RecordedFinding[];
      readonly missing: readonly string[];
      readonly unchecked: readonly string[];
      readonly judged: readonly string[];
    }>();
  });

  it("treats offered values as unknown, since they arrive unparsed", () => {
    expectTypeOf<Offer["values"]>().toEqualTypeOf<Readonly<Record<string, unknown>>>();
  });
});
