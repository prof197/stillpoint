import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Citations,
  defineContract,
  derived,
  extracted,
  list,
  type Source,
} from "../contract/index.ts";
import { builtinChecks } from "./builtins.ts";

const contract = defineContract({
  name: "toy_order",
  version: 1,
  source: import.meta.url,
  description: "An order with extracted, derived and list fields.",
  input: z.object({ orderId: z.string() }),
  fields: {
    vendor: extracted(z.string()),
    amount: extracted(z.number()),
    address: extracted(z.object({ city: z.string(), zip: z.string() })),
    summary: derived(z.string()),
    items: list({
      sku: extracted(z.string()),
      quantity: extracted(z.number()),
      task: derived(z.string()),
      note: derived(z.string().optional()),
    }),
  },
  checks: [],
});

const sources: Source[] = [
  {
    id: "po",
    kind: "lookup",
    lookup: "get_po",
    args: { orderId: "order-001" },
    content: {
      vendor: "Example Vendor One",
      total: 1200,
      address: { city: "Springfield", zip: "00001" },
      lines: [
        { sku: "SKU-1", quantity: 3 },
        { sku: "SKU-2", quantity: 5 },
      ],
      memo: "Deliver   to dock\n  4 by Friday; Example Vendor One pays freight.",
    },
  },
  { id: "note", kind: "supplied", content: "The vendor is Example Vendor One." },
];

const values = {
  vendor: "Example Vendor One",
  amount: 1200,
  address: { zip: "00001", city: "Springfield" },
  summary: "Two lines for the dock.",
  items: [
    { sku: "SKU-1", quantity: 3, task: "Unload" },
    { sku: "SKU-2", quantity: 5, task: "Shelve" },
  ],
};

const citations: Citations = {
  vendor: [{ source: "po", at: "vendor" }],
  amount: [{ source: "po", at: "total" }],
  address: [{ source: "po", at: "address" }],
  summary: [{ source: "note" }],
  items: [{ source: "po", at: "lines" }],
  "items.0.sku": [{ source: "po", at: "lines.0.sku" }],
  "items.0.quantity": [{ source: "po", at: "lines.0.quantity" }],
  "items.1.sku": [{ source: "po", at: "lines.1.sku" }],
  "items.1.quantity": [{ source: "po", at: "lines.1.quantity" }],
};

const run = (overrides: { values?: object; citations?: Citations } = {}) =>
  builtinChecks(
    contract,
    { ...values, ...overrides.values },
    { ...citations, ...overrides.citations },
    sources,
  );

const at = (checkId: string, path: string) =>
  expect.objectContaining({ checkId, path: [path], checkKind: "builtin" });
const cites = (path: string) => at("cites_recorded_source", path);
const extractedAt = (path: string) => at("extracted_matches_source", path);
const derivedAt = (path: string) => at("derived_has_citation", path);

describe("the built-in checks", () => {
  it("pass a fully cited, matching offer", () => {
    expect(run()).toEqual([]);
  });

  it("give blockers for citations and extracted values, and a flag for derived ones", () => {
    const findings = run({
      citations: {
        summary: [],
        vendor: [{ source: "gone" }],
        amount: [{ source: "po", at: "memo" }],
      },
    });
    expect(findings.map((f) => [f.checkId, f.severity])).toEqual([
      ["cites_recorded_source", "blocker"],
      ["extracted_matches_source", "blocker"],
      ["derived_has_citation", "flag"],
    ]);
  });
});

describe("cites_recorded_source", () => {
  it("reports a citation naming a source this run hasn't recorded, at its key", () => {
    expect(run({ citations: { summary: [{ source: "note" }, { source: "gone" }] } })).toEqual([
      cites("summary"),
    ]);
  });

  it("checks citations at any path, one finding per bad citation", () => {
    const findings = run({
      citations: {
        "items.0": [{ source: "gone" }, { source: "also-gone" }],
        "address.city": [{ source: "po", at: "address.town" }],
      },
    });
    expect(findings).toEqual([cites("address.city"), cites("items.0"), cites("items.0")]);
    expect(findings[1]?.message).toMatch(/"gone"/);
    expect(findings[2]?.message).toMatch(/"also-gone"/);
  });

  it("requires `at` to resolve inside the source's content", () => {
    expect(
      run({
        citations: {
          summary: [
            { source: "po", at: "lines.1.sku" },
            { source: "po", at: "lines.2.sku" },
            { source: "po", at: "lines.length" },
            { source: "note", at: "0" },
          ],
        },
      }),
    ).toEqual([cites("summary"), cites("summary"), cites("summary")]);
  });

  it("refuses a path started at the result's wrapper, and suggests the path inside it", () => {
    const findings = run({
      citations: {
        vendor: [{ source: "po", at: "result.vendor" }],
        address: [{ source: "po", at: "result.nowhere" }],
      },
    });
    expect(findings.filter((f) => f.checkId === "cites_recorded_source")).toEqual([
      cites("vendor"),
      cites("address"),
    ]);
    expect(findings[0]?.message).toBe(
      `Cites "result.vendor" in source "po", which its content doesn't have; paths start inside the lookup's result, so cite "vendor"`,
    );
    expect(findings[1]?.message).toBe(
      `Cites "result.nowhere" in source "po", which its content doesn't have`,
    );
  });

  it("reports in contract order, items by index, whatever order the citations arrive in", () => {
    const findings = run({
      citations: {
        "items.10.note": [{ source: "gone" }],
        "items.2.task": [{ source: "gone" }],
        "items.2.sku": [{ source: "gone" }],
        "items.2": [{ source: "gone" }],
        summary: [{ source: "gone" }],
        vendor: [{ source: "gone" }],
      },
    });
    expect(
      findings.filter((f) => f.checkId === "cites_recorded_source").map((f) => f.path[0]),
    ).toEqual(["vendor", "summary", "items.2", "items.2.sku", "items.2.task", "items.10.note"]);
  });
});

describe("extracted_matches_source", () => {
  it("asks for a citation at exactly the extracted value's path", () => {
    const findings = run({
      citations: { vendor: [], "items.1.quantity": [] },
    });
    expect(findings).toEqual([extractedAt("vendor"), extractedAt("items.1.quantity")]);
    expect(findings[0]?.message).toBe("Cite the source this value is copied from");
  });

  it("doesn't take a citation above an extracted part as its own", () => {
    const { "items.0.sku": _, ...rest } = citations;
    expect(builtinChecks(contract, values, rest, sources)).toEqual([extractedAt("items.0.sku")]);
  });

  it("accepts a value deep-equal to the cited value", () => {
    expect(run({ citations: { "items.0": [{ source: "po", at: "lines.0" }] } })).toEqual([]);
    expect(run({ values: { address: { city: "Springfield", zip: "00002" } } })).toEqual([
      extractedAt("address"),
    ]);
  });

  it("accepts text or a number written whole in cited text", () => {
    expect(
      run({
        values: { vendor: "4 by Friday" },
        citations: { vendor: [{ source: "po", at: "memo" }] },
      }),
    ).toEqual([]);
    expect(
      run({
        values: { amount: 4 },
        citations: { amount: [{ source: "po", at: "memo" }] },
      }),
    ).toEqual([]);
  });

  it("refuses text that starts or ends inside a word or number, or differs in spacing", () => {
    for (const vendor of ["Vend", "endor One", "dock 4 by Friday"]) {
      expect(
        run({ values: { vendor }, citations: { vendor: [{ source: "po", at: "memo" }] } }),
        vendor,
      ).toEqual([extractedAt("vendor")]);
    }
    expect(
      run({ values: { amount: 120 }, citations: { amount: [{ source: "po", at: "memo" }] } }),
    ).toEqual([extractedAt("amount")]);
  });

  it("needs a value cited at a node that isn't text to equal it exactly", () => {
    expect(run({ values: { amount: 120 } })).toEqual([extractedAt("amount")]);
    expect(run({ values: { amount: 1200.5 } })).toEqual([extractedAt("amount")]);
  });

  it("needs `at` unless the source is a single string", () => {
    const findings = run({ citations: { vendor: [{ source: "po" }] } });
    expect(findings).toEqual([extractedAt("vendor")]);
    expect(findings[0]?.message).toMatch(/give "at"/);

    const letter: Source = {
      id: "letter",
      kind: "lookup",
      lookup: "get_letter",
      args: {},
      content: "Received from Example Vendor One, with thanks.",
    };
    expect(
      builtinChecks(contract, values, { ...citations, vendor: [{ source: "letter" }] }, [
        ...sources,
        letter,
      ]),
    ).toEqual([]);
  });

  it("refuses an empty or blank value, whatever it cites", () => {
    for (const vendor of ["", "   "]) {
      const findings = run({ values: { vendor } });
      expect(findings, JSON.stringify(vendor)).toEqual([extractedAt("vendor")]);
      expect(findings[0]?.message).toMatch(/can't be empty/);
    }
    expect(run({ values: { vendor: "" }, citations: { vendor: [] } })).toEqual([
      extractedAt("vendor"),
    ]);
  });

  it("is case-sensitive", () => {
    expect(
      run({
        values: { vendor: "example vendor one" },
        citations: { vendor: [{ source: "po", at: "memo" }] },
      }),
    ).toEqual([extractedAt("vendor")]);
  });

  it("refuses a supplied source, even one whose text holds the value", () => {
    const findings = run({ citations: { vendor: [{ source: "note" }] } });
    expect(findings).toEqual([extractedAt("vendor")]);
    expect(findings[0]?.message).toMatch(/supplied/);
  });

  it("takes an upstream run's values as recorded, as it takes a lookup's", () => {
    const upstream: Source = {
      id: "upstream-order-1",
      kind: "upstream",
      dependency: "order",
      runId: "run-001",
      content: { vendor: "Example Vendor One", total: 1200 },
    };
    const run = (cited: Citations, vendor = "Example Vendor One") =>
      builtinChecks(contract, { ...values, vendor }, { ...citations, ...cited }, [
        ...sources,
        upstream,
      ]).filter((finding) => finding.path[0] === "vendor");
    const cited = { vendor: [{ source: "upstream-order-1", at: "vendor" }] };
    expect(run(cited)).toEqual([]);
    expect(run(cited, "Example Vendor Two")).toEqual([extractedAt("vendor")]);
  });

  it("judges every citation of a value, one finding per failing citation", () => {
    const findings = run({
      values: { items: [{ sku: "SKU-9", quantity: 3, task: "Unload" }, values.items[1]] },
      citations: {
        "items.0.sku": [
          { source: "po", at: "lines.0.sku" },
          { source: "po", at: "lines.1.sku" },
          { source: "po", at: "vendor" },
        ],
      },
    });
    expect(findings).toEqual([
      extractedAt("items.0.sku"),
      extractedAt("items.0.sku"),
      extractedAt("items.0.sku"),
    ]);
  });

  it("fails a matching value when another of its citations doesn't match", () => {
    expect(
      run({
        citations: {
          vendor: [
            { source: "po", at: "vendor" },
            { source: "po", at: "address.city" },
          ],
        },
      }),
    ).toEqual([extractedAt("vendor")]);
  });

  it("leaves citations that cite nothing to cites_recorded_source", () => {
    expect(
      run({
        citations: {
          vendor: [{ source: "gone" }],
          amount: [
            { source: "po", at: "nowhere" },
            { source: "po", at: "total" },
          ],
        },
      }),
    ).toEqual([cites("vendor"), cites("amount")]);
  });

  it("judges only the fields present", () => {
    const { vendor: _, ...partial } = values;
    expect(builtinChecks(contract, partial, citations, sources)).toEqual([]);
  });
});

describe("derived_has_citation", () => {
  it("flags a derived field with no citation", () => {
    const findings = run({ citations: { summary: [] } });
    expect(findings).toEqual([derivedAt("summary")]);
    expect(findings[0]?.severity).toBe("flag");
  });

  it("counts a citation at a derived part's own path or any path above it", () => {
    const { items: _, ...withoutList } = citations;
    expect(builtinChecks(contract, values, withoutList, sources)).toEqual([
      derivedAt("items.0.task"),
      derivedAt("items.1.task"),
    ]);
    expect(
      builtinChecks(
        contract,
        values,
        {
          ...withoutList,
          "items.0": [{ source: "note" }],
          "items.1.task": [{ source: "note" }],
        },
        sources,
      ),
    ).toEqual([]);
  });

  it("doesn't count a citation below a derived value, or one with no entries", () => {
    expect(
      run({
        values: { summary: "Two lines." },
        citations: { summary: [], "summary.x": [{ source: "note" }] },
      }).map((f) => f.checkId),
    ).toContain("derived_has_citation");
    const { items: _, ...withoutList } = citations;
    expect(
      builtinChecks(contract, values, { ...withoutList, items: [] }, sources).map((f) => f.path[0]),
    ).toEqual(["items.0.task", "items.1.task"]);
  });

  it("skips an optional part left out, and judges it once it's offered", () => {
    const { items: _, ...withoutList } = citations;
    const cited = {
      ...withoutList,
      "items.0.task": [{ source: "note" }],
      "items.1.task": [{ source: "note" }],
    };
    expect(builtinChecks(contract, values, cited, sources)).toEqual([]);
    const withNote = {
      ...values,
      items: [{ ...values.items[0], note: "Fragile" }, values.items[1]],
    };
    expect(builtinChecks(contract, withNote, cited, sources)).toEqual([derivedAt("items.0.note")]);
  });
});
