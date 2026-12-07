import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  type Check,
  type Citations,
  defineContract,
  derived,
  extracted,
  type Field,
  type Fields,
  list,
  type Offer,
  type RunContext,
} from "../contract/index.ts";
import { coverage, validate } from "./index.ts";

const contract = defineContract({
  name: "toy_quote",
  version: 1,
  source: import.meta.url,
  description: "A quote for one job.",
  input: z.object({ jobId: z.string() }),
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int().nonnegative()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "total_is_round",
      severity: "blocker",
      covers: ["total"],
      run: (v) => (v.total % 100 === 0 ? [] : [{ path: "total", message: "Round to 100" }]),
    },
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Too long" }]),
    },
    {
      id: "note_mentions_customer",
      severity: "info",
      covers: ["note", "customer"],
      run: (v) =>
        v.note.includes(v.customer) ? [] : [{ path: "note", message: "Doesn't name them" }],
    },
  ],
});

const run: RunContext = {
  input: { jobId: "job-001" },
  startedAt: "2026-03-01T09:00:00Z",
  sources: [
    {
      id: "s1",
      kind: "lookup",
      lookup: "get_job",
      args: { jobId: "job-001" },
      content: { customer: "Customer 1" },
    },
  ],
};

const citations: Citations = {
  customer: [{ source: "s1", at: "customer" }],
  total: [{ source: "s1" }],
  note: [{ source: "s1" }],
};
const values = { customer: "Customer 1", total: 300, note: "For Customer 1" };
const offer = (v: object = {}, c: Citations = {}): Offer => ({
  values: { ...values, ...v },
  citations: { ...citations, ...c },
});
const checkIds = (o: Offer) => validate(contract, o, run).findings.map((f) => f.checkId);

describe("validate", () => {
  it("returns valid with no findings for a complete, cited, passing offer", () => {
    expect(validate(contract, offer(), run)).toEqual({
      outcome: "valid",
      findings: [],
      missing: [],
      unchecked: [],
      judged: [],
    });
  });

  it("stops at a schema blocker, reporting missing fields and unchecked ones still", () => {
    const loose = defineContract({
      ...contract,
      fields: { ...contract.fields, memo: derived(z.string()) },
    });
    const result = validate(
      loose,
      {
        values: { total: "300", note: "x".repeat(30) },
        citations: { customer: [{ source: "gone" }] },
      },
      run,
    );
    expect(result).toEqual({
      outcome: "invalid",
      findings: [expect.objectContaining({ checkId: "schema", path: ["total"] })],
      missing: ["customer", "memo"],
      unchecked: ["memo"],
      judged: [],
    });
  });

  it("runs the built-ins on a partial offer but holds back the contract checks", () => {
    const result = validate(
      contract,
      { values: { total: 333, note: "x".repeat(30) }, citations: {} },
      run,
    );
    expect(result.outcome).toBe("incomplete");
    expect(result.missing).toEqual(["customer"]);
    expect(result.findings.map((f) => [f.checkId, f.path[0]])).toEqual([
      ["derived_has_citation", "total"],
      ["derived_has_citation", "note"],
    ]);
  });

  it("is invalid, not incomplete, when a partial offer has a blocker", () => {
    const result = validate(contract, { values: { customer: "Someone else" }, citations }, run);
    expect(result.outcome).toBe("invalid");
    expect(result.missing).toEqual(["total", "note"]);
  });

  it("keeps running contract checks after a built-in blocker, and reports in stage order", () => {
    const o = offer(
      { total: 333, note: "x".repeat(30) },
      { note: [], customer: [{ source: "gone" }, { source: "s1", at: "customer" }] },
    );
    expect(checkIds(o)).toEqual([
      "cites_recorded_source",
      "derived_has_citation",
      "total_is_round",
      "note_is_short",
      "note_mentions_customer",
    ]);
    expect(validate(contract, o, run).outcome).toBe("invalid");
  });

  it("is valid with flags and info findings alone", () => {
    const result = validate(
      contract,
      offer({ note: "Something long and unrelated" }, { note: [] }),
      run,
    );
    expect(result.findings.map((f) => f.severity)).toEqual(["flag", "flag", "info"]);
    expect(result.outcome).toBe("valid");
  });

  it("is pure: the same inputs give the same validation, and the offer is left as it was", () => {
    const o = offer({ total: 333 });
    const before = structuredClone(o);
    expect(validate(contract, o, run)).toEqual(validate(contract, o, run));
    expect(o).toEqual(before);
  });
});

describe("coverage", () => {
  const covered = defineContract({
    name: "toy_coverage",
    version: 1,
    source: import.meta.url,
    description: "Fields covered every way, and not at all.",
    input: z.object({}),
    fields: {
      name: extracted(z.string()),
      lines: list({ sku: extracted(z.string()), memo: derived(z.string()) }),
      tasks: list({ task: derived(z.string()) }),
      total: derived(z.number()),
      summary: derived(z.string()),
    },
    checks: [
      { id: "total_positive", severity: "blocker", covers: ["total", "name"], run: () => [] },
      { id: "name_known", severity: "flag", covers: ["name"], run: () => [] },
    ],
  });

  it("lists each field's checks, built-in first, then contract checks as written", () => {
    expect(coverage(covered)).toEqual({
      fields: {
        name: ["extracted_matches_source", "total_positive", "name_known"],
        lines: ["extracted_matches_source"],
        tasks: [],
        total: ["total_positive"],
        summary: [],
      },
      unchecked: ["tasks", "summary"],
      judged: [],
    });
  });

  it("comes back from validate whatever the outcome", () => {
    for (const values of [
      {},
      { name: 1 },
      { name: "x", lines: [], tasks: [], total: 1, summary: "" },
    ]) {
      expect(validate(covered, { values, citations: {} }, run).unchecked).toEqual([
        "tasks",
        "summary",
      ]);
    }
  });
});

// Properties over generated contracts and offers.

const FIELD_NAMES = ["a", "b", "c", "d", "e"] as const;
type Name = (typeof FIELD_NAMES)[number];

const coversArb = fc.uniqueArray(fc.constantFrom(...FIELD_NAMES), { minLength: 1, maxLength: 3 });

interface CheckSpec {
  readonly severity: "blocker" | "flag" | "info";
  readonly gate: boolean;
  readonly covers: readonly Name[];
  /** How many findings it reports, each at a covered field; -1 throws. */
  readonly reports: number;
}

const toCheck = (spec: CheckSpec, id: string): Check => {
  const run = () => {
    if (spec.reports < 0) throw new Error("generated failure");
    return Array.from({ length: spec.reports }, (_, i) => ({
      path: `${spec.covers[i % spec.covers.length]}`,
      message: `finding ${i}`,
    }));
  };
  const base = { id, covers: spec.covers, run };
  return spec.severity === "blocker"
    ? { ...base, severity: "blocker", gate: spec.gate }
    : { ...base, severity: spec.severity };
};

const build = (fields: Fields, checks: readonly Check[]): AnyContract =>
  defineContract({
    name: "generated",
    version: 1,
    source: import.meta.url,
    description: "A generated contract.",
    input: z.unknown(),
    fields,
    checks,
  } as unknown as Parameters<typeof defineContract>[0]);

describe("properties", () => {
  const fields: Fields = {
    a: extracted(z.string()),
    b: derived(z.number()),
    c: derived(z.string()),
    d: list({ x: extracted(z.string()), y: derived(z.number()) }),
    e: extracted(z.number()),
  };
  const goodValue: Record<Name, unknown> = {
    a: "Customer 1",
    b: 3,
    c: "a note",
    d: [{ x: "Customer 1", y: 1 }],
    e: 3,
  };
  // Mostly right, so about a third of offers are complete and reach the contract checks; the
  // rest are absent or the wrong type, so the earlier stops get exercised too.
  const valueArb = (name: Name) =>
    fc.oneof(
      { arbitrary: fc.constant(goodValue[name]), weight: 8 },
      { arbitrary: fc.constant(undefined), weight: 1 },
      { arbitrary: fc.constant<unknown>(name === "a" || name === "c" ? 42 : "x"), weight: 1 },
    );
  const goodCitations: Citations = {
    a: [{ source: "s1", at: "customer" }],
    b: [{ source: "s1" }],
    c: [{ source: "s1" }],
    d: [{ source: "s1" }],
    "d.0.x": [{ source: "s1", at: "customer" }],
    e: [{ source: "s1", at: "count" }],
  };
  const offerArb: fc.Arbitrary<Offer> = fc.record({
    values: fc.record(
      Object.fromEntries(FIELD_NAMES.map((n) => [n, valueArb(n)])) as Record<
        Name,
        fc.Arbitrary<unknown>
      >,
    ),
    // Usually the citations a clean offer needs, so built-in blockers don't decide most
    // outcomes; otherwise any mix of good and bad ones.
    citations: fc.oneof(
      { arbitrary: fc.constant(goodCitations), weight: 3 },
      {
        arbitrary: fc.dictionary(
          fc.constantFrom("a", "b", "c", "d", "d.0", "d.0.x", "e"),
          fc.array(
            fc.record(
              { source: fc.constantFrom("s1", "gone"), at: fc.constantFrom("customer", "count") },
              { requiredKeys: ["source"] },
            ),
            { maxLength: 2 },
          ),
        ),
        weight: 1,
      },
    ),
  });
  const propertyRun: RunContext = {
    input: {},
    startedAt: "2026-03-01T09:00:00Z",
    sources: [
      {
        id: "s1",
        kind: "lookup",
        lookup: "get",
        args: {},
        content: { customer: "Customer 1", count: 3 },
      },
    ],
  };

  const scoredArb = fc.record({
    severity: fc.constantFrom("blocker" as const, "flag" as const),
    gate: fc.boolean(),
    covers: coversArb,
    reports: fc.integer({ min: -1, max: 2 }),
  });
  const infoArb = fc.record({
    severity: fc.constant("info" as const),
    gate: fc.constant(false),
    covers: coversArb,
    reports: fc.integer({ min: 1, max: 3 }),
  });

  it("info findings never change the outcome or the other findings", () => {
    fc.assert(
      fc.property(
        offerArb,
        fc.array(scoredArb, { maxLength: 4 }),
        fc.array(fc.tuple(infoArb, fc.nat()), { minLength: 1, maxLength: 3 }),
        (o, scored, infos) => {
          const base = scored.map((spec, i) => toCheck(spec, `check_${i}`));
          const withInfo = [...base];
          infos.forEach(([spec, at], i) => {
            withInfo.splice(at % (withInfo.length + 1), 0, toCheck(spec, `info_${i}`));
          });
          const without = validate(build(fields, base), o, propertyRun);
          const withInfoChecks = validate(build(fields, withInfo), o, propertyRun);
          expect(withInfoChecks.outcome).toBe(without.outcome);
          expect(withInfoChecks.findings.filter((f) => f.severity !== "info")).toEqual(
            without.findings,
          );
        },
      ),
    );
  });

  const fieldArb: fc.Arbitrary<Field> = fc.oneof(
    fc.constant(extracted(z.string())),
    fc.constant(derived(z.string())),
    fc
      .array(fc.constantFrom("extracted" as const, "derived" as const), {
        minLength: 1,
        maxLength: 3,
      })
      .map((kinds) =>
        list(
          Object.fromEntries(
            kinds.map((kind, i) => [
              `part${i}`,
              kind === "extracted" ? extracted(z.string()) : derived(z.string()),
            ]),
          ),
        ),
      ),
  );

  it("unchecked is exactly the fields no check covers, whatever the offer", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...FIELD_NAMES), { minLength: 1 }).chain((names) =>
          fc.record({
            fields: fc
              .tuple(...names.map(() => fieldArb))
              .map((fs) => Object.fromEntries(names.map((n, i) => [n, fs[i]]))),
            covers: fc.array(fc.uniqueArray(fc.constantFrom(...names), { minLength: 1 }), {
              maxLength: 4,
            }),
          }),
        ),
        fc.dictionary(fc.constantFrom(...FIELD_NAMES), fc.oneof(fc.string(), fc.integer())),
        ({ fields: generated, covers }, values) => {
          const checks = covers.map((c, i) =>
            toCheck({ severity: "flag", gate: false, covers: c, reports: 0 }, `check_${i}`),
          );
          const contract = build(generated as Fields, checks);
          const holdsExtracted = (f: Field) =>
            f.kind === "list"
              ? Object.values(f.parts).some((p) => p.kind === "extracted")
              : f.kind === "extracted";
          const expected = Object.entries(generated as Fields)
            .filter(
              ([name, f]) => !holdsExtracted(f) && !covers.some((c) => c.includes(name as Name)),
            )
            .map(([name]) => name);
          expect(coverage(contract).unchecked).toEqual(expected);
          expect(validate(contract, { values, citations: {} }, propertyRun).unchecked).toEqual(
            expected,
          );
        },
      ),
    );
  });
});
