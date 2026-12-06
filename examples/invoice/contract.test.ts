import { readdirSync, readFileSync } from "node:fs";
import {
  BUILTIN_CHECK_IDS,
  createCheckContext,
  type Fixture,
  findingPaths,
  fixtureSchema,
  type GoldenOffer,
  goldenOfferSchema,
  type RunContext,
  runFromFixture,
  type Values,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { billedCents, contract, latestFor, linesCents } from "./contract.ts";
import { getBilled, getDeliveries, getEstimate, getPo, JOBS } from "./jobs.ts";

type InvoiceValues = Values<typeof contract.fields>;
type Input = z.output<typeof contract.input>;

function readAll<T>(folder: string, schema: z.ZodType<T>): Map<string, T> {
  const dir = new URL(`./${folder}/`, import.meta.url);
  return new Map(
    readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => [
        name.slice(0, -".json".length),
        schema.parse(JSON.parse(readFileSync(new URL(name, dir), "utf8"))),
      ]),
  );
}

const fixtures: Map<string, Fixture> = readAll("fixtures", fixtureSchema);
const goldens: Map<string, GoldenOffer> = readAll("golden", goldenOfferSchema);

async function runOf(fixtureId: string): Promise<RunContext<Input>> {
  const fixture = fixtures.get(fixtureId);
  if (fixture === undefined) throw new Error(`No fixture "${fixtureId}".`);
  return (await runFromFixture(contract, fixture)) as RunContext<Input>;
}

/** The offer's values parsed field by field, or undefined if any is missing or malformed. */
function parsedValues(values: Readonly<Record<string, unknown>>): InvoiceValues | undefined {
  const parsed: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(contract.fields)) {
    if (values[name] === undefined) return undefined;
    const result = field.schema.safeParse(values[name]);
    if (!result.success) return undefined;
    parsed[name] = result.data;
  }
  return Object.keys(values).every((name) => Object.hasOwn(contract.fields, name))
    ? (parsed as InvoiceValues)
    : undefined;
}

/** Runs the contract checks in order, stopping after a gate that reports anything. */
function contractFindings(values: InvoiceValues, run: RunContext<Input>) {
  const context = createCheckContext(contract, run);
  const findings: { checkId: string; path: string[]; severity: string }[] = [];
  for (const check of contract.checks) {
    const found = check.run(values, context);
    for (const finding of found) {
      findings.push({
        checkId: check.id,
        path: [...findingPaths(finding.path)],
        severity: check.severity,
      });
    }
    if (check.gate === true && found.length > 0) break;
  }
  return findings;
}

async function findingsFor(goldenId: string, change?: (values: InvoiceValues) => InvoiceValues) {
  const golden = goldens.get(goldenId);
  if (golden === undefined) throw new Error(`No golden offer "${goldenId}".`);
  const values = parsedValues(golden.offer.values);
  if (values === undefined) throw new Error(`"${goldenId}" doesn't reach the contract checks.`);
  return contractFindings(
    change === undefined ? values : change(values),
    await runOf(golden.fixture),
  );
}

const firedIds = async (goldenId: string, change: (values: InvoiceValues) => InvoiceValues) =>
  (await findingsFor(goldenId, change)).map((finding) => finding.checkId);

describe("invoice helpers", () => {
  it("sums quantity times unit price over the lines", () => {
    expect(linesCents([])).toBe(0);
    expect(
      linesCents([
        { quantity: 4, unitCents: 60_000 },
        { quantity: 16, unitCents: 7_500 },
      ]),
    ).toBe(360_000);
  });

  it("sums what earlier invoices billed", () => {
    expect(billedCents({ invoices: [] })).toBe(0);
    expect(
      billedCents({
        invoices: [{ subtotalCents: 150_000 }, { subtotalCents: 25_000 }],
      }),
    ).toBe(175_000);
  });

  it("takes the newest call for the run's job and ignores other jobs", () => {
    const calls = [
      { args: { jobId: "job-001" }, n: 1 },
      { args: { jobId: "job-002" }, n: 2 },
      { args: { jobId: "job-001" }, n: 3 },
    ];
    expect(latestFor(calls, "job-001")?.n).toBe(3);
    expect(latestFor(calls, "job-002")?.n).toBe(2);
    expect(latestFor(calls, "job-009")).toBeUndefined();
  });
});

describe("invoice lookups", () => {
  it("serve every job's records in their declared shapes", async () => {
    for (const jobId of JOBS.keys()) {
      for (const served of [getPo, getEstimate, getDeliveries, getBilled]) {
        const result: unknown = await served.run({ jobId });
        expect(() => served.output.parse(result)).not.toThrow();
      }
    }
  });

  it("list each estimate line's delivery once, in the estimate's order", () => {
    for (const job of JOBS.values()) {
      expect(
        job.deliveries.lines.map((line) => line.description),
        job.jobId,
      ).toEqual(job.estimate.lines.map((line) => line.description));
    }
  });

  it("bill earlier invoices from the estimate, each subtotal the sum of its lines, no line twice", () => {
    for (const job of JOBS.values()) {
      const billed = job.billed.invoices.flatMap((invoice) => {
        expect(invoice.subtotalCents, invoice.invoiceId).toBe(linesCents(invoice.lines));
        for (const line of invoice.lines) expect(job.estimate.lines).toContainEqual(line);
        return invoice.lines.map((line) => line.description);
      });
      expect(new Set(billed).size, job.jobId).toBe(billed.length);
    }
  });

  it("refuse a job that doesn't exist", () => {
    expect(() => getPo.run({ jobId: "job-999" })).toThrow(/No job "job-999"/);
  });
});

describe("invoice fixtures", () => {
  it.each([...fixtures.keys()])("%s replays over the synthetic jobs", async (id) => {
    await expect(runOf(id)).resolves.toBeDefined();
  });
});

describe("invoice golden offers", () => {
  const all = [...goldens.entries()];

  it("number at least ten and reach every route", () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(new Set(all.map(([, g]) => g.expected.route))).toEqual(
      new Set(["settled", "blocked", "review"]),
    );
  });

  it("fire every contract check and every built-in check at least once", () => {
    const fired = new Set(all.flatMap(([, g]) => g.expected.findings.map((f) => f.checkId)));
    for (const id of [...contract.checks.map((c) => c.id), ...BUILTIN_CHECK_IDS]) {
      expect(fired, id).toContain(id);
    }
  });

  it.each(all)("%s names a fixture that exists", (_id, golden) => {
    expect(fixtures.has(golden.fixture)).toBe(true);
  });

  it.each(all)("%s has the outcome and route its findings give", (_id, golden) => {
    const { findings, missing } = golden.expected;
    const blocked = findings.some((f) => f.severity === "blocker");
    const flagged = findings.some((f) => f.severity === "flag");
    expect(golden.expected.outcome).toBe(
      blocked ? "invalid" : missing.length > 0 ? "incomplete" : "valid",
    );
    expect(golden.expected.route).toBe(
      blocked || (missing.length > 0 && golden.submit === "complete")
        ? "blocked"
        : flagged || golden.submit === "as_is"
          ? "review"
          : "settled",
    );
  });

  const checked = all.filter(([, g]) => parsedValues(g.offer.values) !== undefined);

  it.each(checked)("%s gets its expected contract findings", async (id, golden) => {
    const expected = golden.expected.findings.filter((f) => !BUILTIN_CHECK_IDS.has(f.checkId));
    expect(await findingsFor(id)).toEqual(expected);
  });
});

// Each check has a golden offer close enough to its line that a small change crosses it.
describe("invoice checks fire on small changes", () => {
  const withQuantity = (index: number, delta: number) => (v: InvoiceValues) => ({
    ...v,
    lines: v.lines.map((line, i) =>
      i === index ? { ...line, quantity: line.quantity + delta } : line,
    ),
  });

  it("billed_within_po: one more shelving unit passes job-001's PO", async () => {
    expect(await firedIds("settled-first-invoice", withQuantity(0, 1))).toContain(
      "billed_within_po",
    );
  });

  it("billed_within_po: one more ton of rebar passes what job-002's PO has left", async () => {
    expect(await firedIds("settled-closing-bills-the-remainder", withQuantity(0, 1))).toContain(
      "billed_within_po",
    );
  });

  it("closing_leaves_po_unbilled: one ton less on the closing invoice leaves some unbilled", async () => {
    expect(await firedIds("settled-closing-bills-the-remainder", withQuantity(0, -1))).toContain(
      "closing_leaves_po_unbilled",
    );
  });

  it("freight_already_in_po: one cent of freight on job-002", async () => {
    expect(
      await firedIds("settled-closing-bills-the-remainder", (v) => ({
        ...v,
        freightCents: 1,
        totalCents: v.totalCents + 1,
      })),
    ).toEqual(["freight_already_in_po"]);
  });

  it("subtotal_is_sum_of_lines: a subtotal one cent off", async () => {
    expect(
      await firedIds("settled-first-invoice", (v) => ({
        ...v,
        subtotalCents: v.subtotalCents + 1,
        totalCents: v.totalCents + 1,
      })),
    ).toEqual(["subtotal_is_sum_of_lines"]);
  });

  it("bills_only_delivered_lines: one more line, the labor job-007 hasn't delivered", async () => {
    const withLabor = (v: InvoiceValues) => {
      const lines = [
        ...v.lines,
        { description: "Plumbing labor, hours", quantity: 20, unitCents: 5500 },
      ];
      const subtotalCents = linesCents(lines);
      return { ...v, lines, subtotalCents, totalCents: subtotalCents + v.freightCents };
    };
    expect(await firedIds("settled-first-invoice-delivered-lines", withLabor)).toEqual([
      "bills_only_delivered_lines",
    ]);
  });

  it("delivered_line_unbilled: one delivered line left off job-007's first invoice", async () => {
    const withoutLast = (v: InvoiceValues) => {
      const lines = v.lines.slice(0, -1);
      return {
        ...v,
        lines,
        subtotalCents: linesCents(lines),
        totalCents: linesCents(lines) + v.freightCents,
      };
    };
    expect(await firedIds("settled-first-invoice-delivered-lines", withoutLast)).toEqual([
      "delivered_line_unbilled",
    ]);
  });

  it("total_is_subtotal_plus_freight: a total one cent off", async () => {
    expect(
      await firedIds("settled-first-invoice", (v) => ({ ...v, totalCents: v.totalCents + 1 })),
    ).toEqual(["total_is_subtotal_plus_freight"]);
  });
});
