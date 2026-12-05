import { defineContract, derived, extracted, list } from "stillpoint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Witness } from "./break-one-field.ts";
import { coverageReport } from "./coverage.ts";

const contract = defineContract({
  name: "toy_invoice",
  version: 2,
  source: import.meta.url,
  description: "Invoice lines, a subtotal and a memo nothing checks.",
  input: z.object({}),
  fields: {
    lines: list({
      description: extracted(z.string()),
      quantity: extracted(z.number().int()),
      note: derived(z.string()),
    }),
    subtotalCents: derived(z.number().int()),
    memo: derived(z.string()),
  },
  checks: [
    {
      id: "subtotal_is_sum",
      severity: "blocker",
      gate: true,
      covers: ["lines", "subtotalCents"],
      run: () => [],
    },
    { id: "no_empty_lines", severity: "flag", covers: ["lines"], run: () => [] },
  ],
});

const witness: Witness = { golden: "g", value: 1 };
const fires = (entries: Record<string, string[]>) =>
  new Map(
    Object.entries(entries).map(([check, fields]) => [
      check,
      new Map(fields.map((field) => [field, witness])),
    ]),
  );

describe("coverageReport", () => {
  const report = coverageReport(
    contract,
    { fires: fires({ subtotal_is_sum: ["lines"], no_empty_lines: ["lines", "subtotalCents"] }) },
    ["memo"],
    ["settled", "blocked", "blocked", "review"],
  );

  it("marks each declared cover proven or not, and a stray firing", () => {
    const cells = report
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) =>
        line
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim()),
      );
    const [header, separator, ...body] = cells;
    expect(separator?.every((cell) => /^-{3,}$/.test(cell))).toBe(true);
    expect([header, ...body]).toEqual([
      ["Field", "Kind", "`subtotal_is_sum`", "`no_empty_lines`", "`extracted_matches_source`"],
      [
        "`lines`",
        "list: description (extracted), quantity (extracted), note (derived)",
        "proven",
        "proven",
        "description, quantity",
      ],
      ["`subtotalCents`", "derived", "**not proven**", "**fires, not covered**", ""],
      ["`memo`", "derived", "", "", ""],
    ]);
  });

  it("pads the table's columns, as the formatter would", () => {
    const widths = report
      .split("\n")
      .filter((line) => line.startsWith("|"))
      .map((line) => line.length);
    expect(new Set(widths).size).toBe(1);
  });

  it("names the contract and version, lists severities and gates, and the unchecked fields", () => {
    expect(report.startsWith("# Coverage: toy_invoice\n\nVersion 2.")).toBe(true);
    expect(report).toContain("- `subtotal_is_sum`: blocker, gate\n- `no_empty_lines`: flag\n");
    expect(report).toContain("## Unchecked fields\n\n- `memo`\n");
  });

  it("counts the golden offers by route", () => {
    expect(report).toContain(
      "4 golden offers, each held to its exact findings, outcome and route: 1 settle, 1 go to review and 2 are blocked.",
    );
  });

  it("is the same text every time", () => {
    const again = coverageReport(
      contract,
      { fires: fires({ no_empty_lines: ["subtotalCents", "lines"], subtotal_is_sum: ["lines"] }) },
      ["memo"],
      ["settled", "blocked", "blocked", "review"],
    );
    expect(again).toBe(report);
  });
});
