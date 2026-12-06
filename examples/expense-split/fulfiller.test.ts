import { explainReason, isFulfiller } from "stillpoint";
import { describe, expect, it } from "vitest";
import { splitTrip, splitter } from "./fulfiller.ts";

describe("the plain-code fulfiller", () => {
  it("is a fulfiller the check command can find", () => {
    expect(isFulfiller(splitter)).toBe(true);
  });

  for (const tripId of ["trip-001", "trip-002"]) {
    it(`fills ${tripId} with no findings, waits for a person at assist, and settles on approval`, async () => {
      const { submitted, approved } = await splitTrip(tripId);
      expect(submitted.result).toBe("review");
      expect(submitted.reasons).toEqual([explainReason({ kind: "assist" })]);
      expect(approved.status).toBe("settled");
    });
  }
});
