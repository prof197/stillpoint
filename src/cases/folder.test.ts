import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { type LabeledCase, labeledCaseSchema } from "../ledger/index.ts";
import { readBacklog } from "./backlog.ts";
import { exportCases } from "./export.ts";
import { casesDirOf } from "./folder.ts";
import { type CaseFile, readCaseFiles } from "./format.ts";

const getJob = lookup({
  name: "get_job",
  description: "One job by id.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: () => ({ customer: "Customer 1", total: 300 }),
});

const fields = {
  customer: extracted(z.string()),
  total: derived(z.number().int()),
  note: derived(z.string()),
};

const noteIsShort = {
  id: "note_is_short",
  severity: "flag" as const,
  covers: ["note"] as const,
  run: (v: { note: string }) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Long" }]),
};

/**
 * The toy contract as it was reviewed, and as it stands once someone adds the check a wrong
 * total showed was missing. Both are defined in a module inside `dir`, so their cases folder
 * is `dir/cases`.
 */
function contracts(dir: string) {
  const base = {
    name: "toy_quote",
    source: pathToFileURL(join(dir, "contract.ts")).href,
    description: "A quote for one job.",
    input: z.object({ jobId: z.string() }),
    lookups: [getJob],
    fields,
  };
  const before = defineContract({ ...base, version: 1, checks: [noteIsShort] });
  const after = defineContract({
    ...base,
    version: 2,
    checks: [
      noteIsShort,
      {
        id: "total_matches_job",
        severity: "blocker",
        covers: ["total"],
        run: (v, context) => {
          const job = context.recorded("get_job").at(-1)?.result;
          return job === undefined || v.total === job.total
            ? []
            : [{ path: "total", message: `The job's total is ${job.total}` }];
        },
      },
    ],
  });
  return { before, after };
}

const person = { kind: "person", name: "reviewer-one" } as const;

/** The agent quoted 400 for a job whose total is 300; overrides make other reviews of it. */
function labeled(overrides: Partial<LabeledCase> = {}): LabeledCase {
  return labeledCaseSchema.parse({
    runId: "run-001",
    population: "toy_quote@1",
    contract: { name: "toy_quote", version: 1 },
    input: { jobId: "job-001" },
    startedAt: "2026-03-01T09:00:00Z",
    lookups: [
      {
        lookup: "get_job",
        args: { jobId: "job-001" },
        result: {
          ok: true,
          sourceId: "get_job-1",
          content: { total: 300, customer: "Customer 1" },
          contentHash: "0".repeat(64),
        },
      },
    ],
    reviewSeq: 5,
    reviewedAt: "2026-03-01T09:05:00Z",
    agentOfferSeq: 3,
    agentValues: { customer: "Customer 1", total: 400, note: "Quoted" },
    agentCitations: {
      customer: [{ source: "get_job-1", at: "customer" }],
      total: [{ source: "get_job-1", at: "total" }],
      note: [{ source: "get_job-1" }],
    },
    supplied: [],
    acceptedValues: { customer: "Customer 1", total: 300, note: "Quoted" },
    changedFields: ["total"],
    action: "correct",
    reviewer: person,
    verdicts: [],
    changes: [{ field: "total", before: 400, after: 300, note: "The job's total" }],
    ...overrides,
  });
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "stillpoint-cases-"));
}

describe("exporting cases", () => {
  it("writes each case beside its contract's module as sorted, two-space JSON", () => {
    const dir = tempDir();
    const { before } = contracts(dir);
    expect(casesDirOf(before)).toBe(join(dir, "cases"));
    const result = exportCases([labeled()], [before]);
    const path = join(dir, "cases", "run-001.5.json");
    expect(result).toEqual({
      written: [{ id: "run-001.5", contract: "toy_quote", path }],
      unchanged: [],
      skipped: [],
    });
    const text = readFileSync(path, "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    expect(text).toContain('\n  "case": {\n    "acceptedValues": {');
    // The lookup's content arrived with total first; its keys are written sorted all the same.
    expect(text.indexOf('"customer": "Customer 1",\n')).toBeLessThan(text.indexOf('"total": 300'));
    expect(readCaseFiles(join(dir, "cases"))).toEqual([{ case: labeled() }]);
  });

  it("writes the same bytes again, keeps a filing, and leaves other files alone", () => {
    const dir = tempDir();
    const { before } = contracts(dir);
    const cases = join(dir, "cases");
    mkdirSync(cases);
    writeFileSync(join(cases, "run-777.4.json"), "another ledger's case\n");
    const filing = { as: "agent_eval", by: person, at: "2026-03-02T09:00:00Z" } as const;
    writeFileSync(join(cases, "run-001.5.json"), JSON.stringify({ case: labeled(), filing }));

    const first = exportCases([labeled()], [before]);
    expect(first.written.map((exported) => exported.id)).toEqual(["run-001.5"]);
    const again = exportCases([labeled()], [before]);
    expect(again).toMatchObject({ written: [], unchanged: [{ id: "run-001.5" }] });

    expect(readdirSync(cases).sort()).toEqual(["run-001.5.json", "run-777.4.json"]);
    const kept = JSON.parse(readFileSync(join(cases, "run-001.5.json"), "utf8")) as CaseFile;
    expect(kept.filing).toEqual(filing);
    expect(readFileSync(join(cases, "run-777.4.json"), "utf8")).toBe("another ledger's case\n");
  });

  it("reports cases of contracts not given rather than writing them", () => {
    const dir = tempDir();
    const { before } = contracts(dir);
    const other = labeled({ runId: "run-009", contract: { name: "toy_other", version: 1 } });
    expect(exportCases([other, labeled()], [before])).toMatchObject({
      written: [{ id: "run-001.5" }],
      skipped: [{ id: "run-009.5", contract: "toy_other" }],
    });
    expect(readdirSync(join(dir, "cases"))).toEqual(["run-001.5.json"]);
  });

  it("refuses a file holding another review under the same name, writing nothing", () => {
    const dir = tempDir();
    const { before } = contracts(dir);
    const clash = labeled({ startedAt: "2026-04-01T09:00:00Z" });
    exportCases([clash], [before]);
    const text = readFileSync(join(dir, "cases", "run-001.5.json"), "utf8");
    const fresh = labeled({ runId: "run-002" });
    expect(() => exportCases([fresh, labeled()], [before])).toThrow(/different review/);
    expect(readdirSync(join(dir, "cases"))).toEqual(["run-001.5.json"]);
    expect(readFileSync(join(dir, "cases", "run-001.5.json"), "utf8")).toBe(text);
  });

  it("refuses a contract whose source isn't a file", () => {
    const { before } = contracts(tempDir());
    const remote = defineContract({ ...before, source: "https://example.test/contract.ts" });
    expect(() => exportCases([labeled()], [remote])).toThrow(/isn't a file URL/);
  });
});

describe("the eval backlog", () => {
  function exported(dir: string, cases: LabeledCase[]) {
    const { before, after } = contracts(dir);
    exportCases(cases, [before]);
    return { before, after };
  }

  it("lists unfiled corrections oldest first, judging each by the checks as they stand", () => {
    const dir = tempDir();
    const older = labeled({ runId: "run-002", reviewedAt: "2026-02-01T09:00:00Z" });
    const approved = labeled({ runId: "run-003", action: "approve", changedFields: [] });
    const { before, after } = exported(dir, [labeled(), older, approved]);

    const waiting = readBacklog([before]);
    expect(waiting.map((entry) => entry.id)).toEqual(["run-002.5", "run-001.5"]);
    expect(waiting[0]?.path).toBe(join(dir, "cases", "run-002.5.json"));
    expect(waiting[0]?.judgment).toEqual({ kind: "wrong_but_valid" });

    const [caught] = readBacklog([after]);
    expect(caught?.judgment).toMatchObject({
      kind: "caught",
      objections: [{ checkId: "total_matches_job", severity: "blocker", path: ["total"] }],
      missing: [],
    });
  });

  it("says why it can't judge a case whose input no longer parses", () => {
    const dir = tempDir();
    const { before } = exported(dir, [labeled({ input: { jobId: 1 } })]);
    expect(readBacklog([before])[0]?.judgment).toEqual({
      kind: "unjudged",
      reason: "its input doesn't parse under toy_quote v1",
    });
  });
});
