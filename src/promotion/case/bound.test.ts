import { describe, expect, it } from "vitest";
import { cleanRunsFor, lowerBound, regularizedBeta } from "./bound.ts";

/**
 * P(X >= k) for X ~ Binomial(n, p), summed term by term in logs: worked out independently of the
 * incomplete beta, so it checks the bound rather than restating it.
 */
function upperTail(k: number, n: number, p: number): number {
  let logChoose = 0;
  let sum = 0;
  for (let i = 0; i <= n; i++) {
    if (i > 0) logChoose += Math.log(n - i + 1) - Math.log(i);
    if (i >= k) sum += Math.exp(logChoose + i * Math.log(p) + (n - i) * Math.log1p(-p));
  }
  return sum;
}

describe("the lower bound on agreement", () => {
  it("matches the reference values", () => {
    expect(lowerBound(20, 20)).toBeCloseTo(0.8609, 4);
    expect(lowerBound(10, 10)).toBeCloseTo(0.7411, 4);
  });

  it("is the bound at which seeing that many agreed has a 5% chance", () => {
    for (const [k, n] of [
      [1, 1],
      [1, 5],
      [7, 10],
      [18, 20],
      [45, 50],
      [140, 149],
      [290, 300],
    ] as const) {
      const bound = lowerBound(k, n);
      expect(bound).toBeDefined();
      expect(upperTail(k, n, bound ?? 0)).toBeCloseTo(0.05, 9);
    }
  });

  it("is 0.05^(1/n) when every clean run agreed", () => {
    for (const n of [1, 3, 29, 59, 149, 299]) {
      expect(lowerBound(n, n)).toBeCloseTo(0.05 ** (1 / n), 12);
    }
  });

  it("is zero when none agreed and undefined when nothing is clean", () => {
    expect(lowerBound(0, 12)).toBe(0);
    expect(lowerBound(0, 0)).toBeUndefined();
  });

  it("refuses counts that aren't counts", () => {
    expect(() => lowerBound(3, 2)).toThrow(/isn't a count/);
    expect(() => lowerBound(-1, 2)).toThrow(/isn't a count/);
    expect(() => lowerBound(1.5, 2)).toThrow(/isn't a count/);
  });

  it("takes 149 clean runs, all agreed, to claim 98%", () => {
    expect(lowerBound(148, 148)).toBeLessThan(0.98);
    expect(lowerBound(149, 149)).toBeGreaterThanOrEqual(0.98);
    expect([0.9, 0.95, 0.98, 0.99].map(cleanRunsFor)).toEqual([29, 59, 149, 299]);
  });

  it("works out the incomplete beta at its known closed forms", () => {
    // I_x(a, 1) = x^a and I_x(1, b) = 1 - (1 - x)^b.
    expect(regularizedBeta(0.3, 4, 1)).toBeCloseTo(0.3 ** 4, 14);
    expect(regularizedBeta(0.3, 1, 6)).toBeCloseTo(1 - 0.7 ** 6, 14);
    expect(regularizedBeta(0.5, 7, 7)).toBeCloseTo(0.5, 14);
    expect(regularizedBeta(0, 2, 3)).toBe(0);
    expect(regularizedBeta(1, 2, 3)).toBe(1);
  });
});
