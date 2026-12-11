import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, list } from "../contract/index.ts";
import { schemaStage } from "./schema-stage.ts";

const contract = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice with a list of lines.",
  input: z.object({ jobId: z.string() }),
  fields: {
    vendor: extracted(z.string().trim()),
    total: derived(z.number().int().nonnegative()),
    lines: list({
      sku: extracted(z.string()),
      quantity: extracted(z.number().int().positive()),
    }),
  },
  checks: [],
});

const blocker = (path: string) =>
  expect.objectContaining({
    checkId: "schema",
    checkKind: "builtin",
    severity: "blocker",
    path: [path],
  });

describe("the schema stage", () => {
  it("passes a complete, well-formed offer and returns the parsed values", () => {
    const stage = schemaStage(contract, {
      values: { vendor: "  Vendor 1 ", total: 300, lines: [{ sku: "SKU-1", quantity: 3 }] },
      citations: {},
    });
    expect(stage).toEqual({
      findings: [],
      missing: [],
      values: { vendor: "Vendor 1", total: 300, lines: [{ sku: "SKU-1", quantity: 3 }] },
    });
  });

  it("lists absent and undefined fields as missing, in contract order, without a finding", () => {
    const stage = schemaStage(contract, {
      values: { total: 300, vendor: undefined },
      citations: {},
    });
    expect(stage.findings).toEqual([]);
    expect(stage.missing).toEqual(["vendor", "lines"]);
    expect(stage.values).toEqual({ total: 300 });
  });

  it("reports each Zod issue as one blocker at the field plus the issue's path", () => {
    const stage = schemaStage(contract, {
      values: {
        vendor: 7,
        total: 300,
        lines: [{ sku: "SKU-1", quantity: 3 }, { sku: "SKU-2", quantity: 0.5 }, { quantity: -1 }],
      },
      citations: {},
    });
    expect(stage.findings).toEqual([
      blocker("vendor"),
      blocker("lines.1.quantity"),
      blocker("lines.2.sku"),
      blocker("lines.2.quantity"),
    ]);
    expect(stage.findings.every((f) => f.message.length > 0)).toBe(true);
    expect(stage.values).toEqual({ total: 300 });
  });

  it("blocks a value offered under a key that isn't a field", () => {
    const stage = schemaStage(contract, {
      values: { vendor: "Vendor 1", subtotal: 100, constructor: 1 },
      citations: {},
    });
    expect(stage.findings).toEqual([blocker("subtotal"), blocker("constructor")]);
  });

  it("blocks a citation whose first segment isn't a field", () => {
    const stage = schemaStage(contract, {
      values: {},
      citations: {
        vendor: [{ source: "s1" }],
        "lines.0.sku": [{ source: "s1" }],
        "line.0.sku": [{ source: "s1" }],
        toString: [{ source: "s1" }],
      },
    });
    expect(stage.findings).toEqual([blocker("line.0.sku"), blocker("toString")]);
  });

  it("orders findings as fields in contract order, then unknown values, then unknown citations", () => {
    const stage = schemaStage(contract, {
      values: { extra: 1, total: -1, vendor: 1 },
      citations: { elsewhere: [{ source: "s1" }] },
    });
    expect(stage.findings.map((f) => f.path[0])).toEqual(["vendor", "total", "extra", "elsewhere"]);
  });

  it("reports a schema that can't run synchronously against its field instead of throwing", () => {
    const { judgment: _, free: __, ...rules } = contract;
    const slow = defineContract({
      ...rules,
      fields: { note: derived(z.string().refine(async () => true)) },
      checks: [],
    });
    const stage = schemaStage(slow, { values: { note: "hello" }, citations: {} });
    expect(stage.findings).toEqual([blocker("note")]);
    expect(stage.findings[0]?.message).toMatch(/schema failed to run/);
  });
});
