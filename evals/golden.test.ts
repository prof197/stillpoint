import { fileURLToPath } from "node:url";
import type { GoldenOffer, Validate, Validation } from "stillpoint";
import { describe, expect, it } from "vitest";
import { goldenSetProblems, routeOf, runGolden, runGoldens } from "./golden.ts";
import { type Example, loadExample } from "./load.ts";
import { fakeValidate } from "./toy/fake-validate.ts";

const toy = await loadExample(fileURLToPath(new URL("./toy/examples/order", import.meta.url)));

function caseOf(id: string, change: (golden: GoldenOffer) => GoldenOffer = (g) => g) {
  const found = toy.golden.find((golden) => golden.id === id);
  if (found === undefined) throw new Error(`No toy golden offer ${id}.`);
  return { id, golden: change(found.golden) };
}

const expecting = (expected: Partial<GoldenOffer["expected"]>) => (golden: GoldenOffer) => ({
  ...golden,
  expected: { ...golden.expected, ...expected },
});

describe("routeOf", () => {
  const validation = (findings: Validation["findings"], missing: string[] = []): Validation => ({
    outcome: "valid",
    findings,
    missing,
    unchecked: [],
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
  ] as const)("routes %s", (_name, v, submit, route) => {
    expect(routeOf(v, submit)).toBe(route);
  });
});

describe("runGolden", () => {
  it("passes a golden offer whose validation matches, in any finding order", async () => {
    const reversed: Validate = (...args) => {
      const v = fakeValidate(...args);
      return { ...v, findings: [...v.findings].reverse() };
    };
    const result = await runGolden(toy, caseOf("blocked-wrong-and-large-total"), reversed);
    expect(result.problems).toEqual([]);
  });

  it("names the example and golden offer, and reports a wrong outcome", async () => {
    const result = await runGolden(
      toy,
      caseOf("settled-small-order", expecting({ outcome: "incomplete" })),
      fakeValidate,
    );
    expect(result.problems).toEqual([
      "order / settled-small-order: outcome: expected incomplete, got valid",
    ]);
  });

  it("diffs findings as a multiset of check, severity and path", async () => {
    const result = await runGolden(
      toy,
      caseOf(
        "blocked-wrong-and-large-total",
        expecting({
          findings: [
            { checkId: "total_is_quantity_times_price", path: ["totalCents"], severity: "blocker" },
            { checkId: "total_is_quantity_times_price", path: ["totalCents"], severity: "blocker" },
            { checkId: "large_order", path: ["quantity"], severity: "flag" },
          ],
        }),
      ),
      fakeValidate,
    );
    expect(result.problems).toEqual([
      [
        "order / blocked-wrong-and-large-total: findings differ",
        "  - expected: large_order flag quantity",
        "  - expected: total_is_quantity_times_price blocker totalCents",
        "  + actual:   large_order flag totalCents",
      ].join("\n"),
    ]);
  });

  it("reports missing fields that differ", async () => {
    const result = await runGolden(
      toy,
      caseOf("blocked-missing-total", expecting({ missing: ["quantity"] })),
      fakeValidate,
    );
    expect(result.problems).toEqual([
      [
        "order / blocked-missing-total: missing fields differ",
        "  - expected: quantity",
        "  + actual:   totalCents",
      ].join("\n"),
    ]);
  });

  it("computes the route from the validation and the submit", async () => {
    const asIs = (golden: GoldenOffer): GoldenOffer => ({ ...golden, submit: "as_is" });
    const result = await runGolden(toy, caseOf("settled-small-order", asIs), fakeValidate);
    expect(result.problems).toEqual([
      "order / settled-small-order: route (submit as_is): expected settled, got review",
    ]);
  });

  it("requires built-in ids to be built-in and every other check a contract check", async () => {
    const mislabelled: Validate = (...args) => {
      const v = fakeValidate(...args);
      return {
        ...v,
        findings: v.findings.map((f) => ({
          ...f,
          checkKind: f.checkKind === "builtin" ? "contract" : "builtin",
        })),
      };
    };
    const schema = await runGolden(toy, caseOf("blocked-quantity-in-words"), mislabelled);
    expect(schema.problems).toEqual([
      "order / blocked-quantity-in-words: finding schema blocker quantity has kind contract, not builtin",
    ]);
    const contract = await runGolden(toy, caseOf("blocked-wrong-total"), mislabelled);
    expect(contract.problems).toEqual([
      "order / blocked-wrong-total: finding total_is_quantity_times_price blocker totalCents has kind builtin, not contract",
    ]);
  });

  it("reports a finding from a check the contract doesn't have", async () => {
    const stranger: Validate = (...args) => {
      const v = fakeValidate(...args);
      return {
        ...v,
        findings: [
          ...v.findings,
          {
            checkId: "stranger",
            checkKind: "contract",
            severity: "info",
            path: ["quantity"],
            message: "",
          },
        ],
      };
    };
    const result = await runGolden(
      toy,
      caseOf(
        "settled-small-order",
        expecting({ findings: [{ checkId: "stranger", path: ["quantity"], severity: "info" }] }),
      ),
      stranger,
    );
    expect(result.problems).toEqual([
      "order / settled-small-order: finding stranger info quantity names no check of this contract",
    ]);
  });
});

describe("goldenSetProblems", () => {
  it("accepts the toy's golden set", async () => {
    expect(goldenSetProblems(toy, await runGoldens(toy, fakeValidate))).toEqual([]);
  });

  it("requires ten offers, all three routes, and every contract check firing", async () => {
    const settledOnly: Example = {
      ...toy,
      golden: toy.golden.filter((g) => g.golden.expected.route === "settled"),
    };
    expect(goldenSetProblems(settledOnly, await runGoldens(settledOnly, fakeValidate))).toEqual([
      "order: has 2 golden offers; it needs at least 10",
      "order: no golden offer is expected to be blocked",
      "order: no golden offer is expected to be review",
      "order: check quantity_in_stock fires on no golden offer",
      "order: check total_is_quantity_times_price fires on no golden offer",
      "order: check large_order fires on no golden offer",
    ]);
  });
});
