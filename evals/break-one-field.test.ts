import { fileURLToPath } from "node:url";
import { defineContract } from "stillpoint";
import { describe, expect, it } from "vitest";
import { breakOneField, preview } from "./break-one-field.ts";
import { runGoldens } from "./golden.ts";
import { type Example, loadExample } from "./load.ts";
import { fakeValidate } from "./toy/fake-validate.ts";

const toy = await loadExample(fileURLToPath(new URL("./toy/examples/order", import.meta.url)));
const golden = await runGoldens(toy, fakeValidate);

/** The toy with some checks' definitions replaced, everything else as written. */
function variant(change: (check: Example["contract"]["checks"][number]) => object): Example {
  const contract = defineContract({
    ...toy.contract,
    checks: toy.contract.checks.map((check) => ({ ...check, ...change(check) })),
  } as Parameters<typeof defineContract>[0]);
  return { ...toy, contract };
}

describe("breakOneField", () => {
  it("proves every covers claim of the toy, with a witness for each", () => {
    const result = breakOneField(toy, golden, fakeValidate);
    expect(result.problems).toEqual([]);
    const proven = Object.fromEntries(
      [...result.fires].map(([check, byField]) => [check, [...byField.keys()].sort()]),
    );
    expect(proven).toEqual({
      quantity_in_stock: ["quantity"],
      total_is_quantity_times_price: ["quantity", "totalCents"],
      large_order: ["totalCents"],
    });
    const witness = result.fires.get("quantity_in_stock")?.get("quantity");
    const order = golden.find((g) => g.id === witness?.golden);
    if (order === undefined) throw new Error("The witness names no golden offer.");
    // The witness is a real break: on its golden offer's run, that quantity is over stock.
    const changed = fakeValidate(
      toy.contract,
      { ...order.offer, values: { ...order.offer.values, quantity: witness?.value } },
      order.run,
    );
    expect(changed.findings.map((f) => f.checkId)).toContain("quantity_in_stock");
  });

  it("catches a covers claim that's wrong in both directions", async () => {
    // The total check reads quantity but stops claiming it; the flag claims quantity but never
    // reads it.
    const miscovered = variant((check) =>
      check.id === "total_is_quantity_times_price"
        ? { covers: ["totalCents"] }
        : check.id === "large_order"
          ? { covers: ["totalCents", "quantity"] }
          : {},
    );
    const result = breakOneField(
      miscovered,
      await runGoldens(miscovered, fakeValidate),
      fakeValidate,
    );
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toMatch(
      /^order: total_is_quantity_times_price fired on a change to quantity, which it doesn't cover \(golden offer [\w-]+, quantity = \d+\)$/,
    );
    expect(result.problems[1]).toBe(
      "order: large_order covers quantity, but no change to quantity made it fire (golden offers tried: blocked-wrong-total, review-as-is-clean, settled-last-unit, settled-small-order)",
    );
  });

  it("starts proofs only where a check ran and passed, so a gate's later checks aren't blamed", () => {
    const result = breakOneField(toy, golden, fakeValidate);
    // On blocked-over-stock-large-total the gate fires and the flag never runs. Moving quantity
    // back into stock lets the flag run on a large total, but that isn't quantity's doing.
    expect(result.openings.get("large_order")).not.toContain("blocked-over-stock-large-total");
    expect(result.openings.get("quantity_in_stock")).not.toContain("blocked-over-stock-gated");
    expect(result.fires.get("large_order")?.has("quantity")).toBe(false);
  });

  it("skips golden offers whose contract checks don't run", () => {
    const openings = [...breakOneField(toy, golden, fakeValidate).openings.values()].flat();
    for (const skipped of [
      "blocked-missing-total",
      "blocked-missing-both",
      "blocked-quantity-in-words",
    ]) {
      expect(openings).not.toContain(skipped);
    }
  });

  it("says when a check never runs without firing, so nothing can prove it", async () => {
    const alwaysFires = variant((check) =>
      check.id === "large_order" ? { run: () => [{ path: "totalCents", message: "Always" }] } : {},
    );
    const results = await runGoldens(alwaysFires, fakeValidate);
    expect(breakOneField(alwaysFires, results, fakeValidate).problems).toEqual([
      "order: large_order runs without firing on no golden offer, so nothing can prove it covers totalCents",
    ]);
  });

  it("gives the same result on every run", () => {
    const summary = () => {
      const result = breakOneField(toy, golden, fakeValidate);
      return { changes: result.changes, fires: [...result.fires].map(([id, m]) => [id, [...m]]) };
    };
    expect(summary()).toEqual(summary());
  });
});

describe("preview", () => {
  it("shows absent, short and long values readably", () => {
    expect(preview(undefined)).toBe("absent");
    expect(preview({ a: 1 })).toBe('{"a":1}');
    expect(preview("x".repeat(500), 10)).toBe('"xxxxxxxxx... (502 characters)');
  });
});
