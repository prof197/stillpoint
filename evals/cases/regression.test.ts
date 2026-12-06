import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CaseFile,
  casesDirOf,
  defineContract,
  derived,
  labeledCaseSchema,
  lookup,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadExamples } from "../load.ts";
import { holdCaseFolder } from "./regression.ts";

const examples = await loadExamples(new URL("../../examples/", import.meta.url));

describe("the committed cases", () => {
  // Each example's cases are held to its contract as it stands; an example with no cases yet
  // has nothing to hold, and passes.
  it.each(examples.map((example) => [example.name, example] as const))("%s", (_, example) => {
    const { problems } = holdCaseFolder(casesDirOf(example.contract), [example.contract]);
    expect(problems).toEqual([]);
  });
});

// A synthetic contract and case, in a fresh folder, to show the runner fails when it should.

const getJob = lookup({
  name: "get_job",
  description: "One job by id.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ total: z.number().int() }),
  run: () => ({ total: 300 }),
});

/** The quote contract, its total check catching a total off from the job's, or not. */
function quote(dir: string, catches: boolean) {
  return defineContract({
    name: "toy_quote",
    version: catches ? 2 : 3,
    source: pathToFileURL(join(dir, "contract.ts")).href,
    description: "A quote for one job.",
    input: z.object({ jobId: z.string() }),
    lookups: [getJob],
    fields: { total: derived(z.number().int()) },
    checks: [
      {
        id: "total_matches_job",
        severity: "blocker",
        covers: ["total"],
        run: (v, context) => {
          const job = context.recorded("get_job").at(-1)?.result;
          // The loosened version lets a total through within 200 of the job's.
          const off = job === undefined ? 0 : Math.abs(v.total - job.total);
          return off > (catches ? 0 : 200)
            ? [{ path: "total", message: "Not the job's total" }]
            : [];
        },
      },
    ],
  });
}

/** The agent quoted 400 for a job whose total is 300, and a person corrected it. */
const corrected = labeledCaseSchema.parse({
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
        content: { total: 300 },
        contentHash: "0".repeat(64),
      },
    },
  ],
  reviewSeq: 5,
  reviewedAt: "2026-03-01T09:05:00Z",
  agentOfferSeq: 3,
  agentValues: { total: 400 },
  agentCitations: { total: [{ source: "get_job-1", at: "total" }] },
  supplied: [],
  acceptedValues: { total: 300 },
  changedFields: ["total"],
  action: "correct",
  reviewer: { kind: "person", name: "reviewer-one" },
  verdicts: [],
  changes: [{ field: "total", before: 400, after: 300 }],
});

const by = { kind: "person", name: "reviewer-one" } as const;
const at = "2026-03-02T09:00:00Z";

function folder(files: Record<string, CaseFile | string>) {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-regression-"));
  mkdirSync(join(dir, "cases"));
  for (const [name, file] of Object.entries(files)) {
    const text = typeof file === "string" ? file : JSON.stringify(file);
    writeFileSync(join(dir, "cases", name), text);
  }
  return dir;
}

describe("holding a cases folder", () => {
  const filed: CaseFile = {
    case: corrected,
    filing: { as: "check_eval", check: "total_matches_job", by, at },
  };

  it("passes a check eval while its check still catches the case", () => {
    const dir = folder({ "run-001.5.json": filed });
    const result = holdCaseFolder(join(dir, "cases"), [quote(dir, true)]);
    expect(result.problems).toEqual([]);
    expect(result.files).toEqual([filed]);
  });

  it("fails, naming the case and its check, once a change stops the check catching it", () => {
    const dir = folder({ "run-001.5.json": filed });
    expect(holdCaseFolder(join(dir, "cases"), [quote(dir, false)]).problems).toEqual([
      "run-001.5: filed as a check eval for total_matches_job, which no longer catches it under toy_quote v3",
    ]);
  });

  it("holds other filings, and unfiled cases, only to parse and name their contract", () => {
    const dir = folder({
      "run-001.5.json": { case: corrected, filing: { as: "agent_eval", by, at } },
      "run-002.5.json": { case: { ...corrected, runId: "run-002" } },
      "run-003.5.json": {
        case: { ...corrected, runId: "run-003", contract: { name: "toy_other", version: 1 } },
      },
    });
    expect(holdCaseFolder(join(dir, "cases"), [quote(dir, false)]).problems).toEqual([
      `run-003.5: fills toy_other, which isn't defined beside ${join(dir, "cases")}`,
    ]);
  });

  it("fails a file that doesn't parse or isn't named for its case", () => {
    const misnamed = folder({ "run-009.5.json": filed });
    expect(holdCaseFolder(join(misnamed, "cases"), [quote(misnamed, true)]).problems).toEqual([
      `${join(misnamed, "cases", "run-009.5.json")}: holds case run-001.5.json, not its name's`,
    ]);
    const broken = folder({ "run-001.5.json": "{" });
    expect(holdCaseFolder(join(broken, "cases"), []).problems).toEqual([
      `${join(broken, "cases", "run-001.5.json")}: not JSON`,
    ]);
  });

  it("passes a folder not made yet", () => {
    const dir = mkdtempSync(join(tmpdir(), "stillpoint-regression-"));
    expect(holdCaseFolder(join(dir, "cases"), [quote(dir, true)])).toEqual({
      files: [],
      problems: [],
    });
  });
});
