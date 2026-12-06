import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgreementRow, caseHash, type PromotionCase } from "stillpoint";
import { describe, expect, it } from "vitest";
import { resultsSchema } from "../agent/results.ts";
import { tempDirs } from "../replay/test-runs.ts";
import { promotionCases, readCase } from "./cases.ts";
import { committedPromotionFiles, promotionCommand } from "./command.ts";

const tempDir = tempDirs();

function row(reviewer: AgreementRow["reviewer"], overrides: Partial<AgreementRow> = {}) {
  return {
    reviewer,
    clean: 0,
    agreed: 0,
    lowerBound: undefined,
    live: 0,
    replayed: 0,
    approvers: [],
    disagreed: [],
    unjudged: [],
    ...overrides,
  } satisfies AgreementRow;
}

/** A synthetic case; readCase reads its rows, unread fields, moved runs, beside and corrections. */
function sampleCase(overrides: Partial<PromotionCase> = {}): PromotionCase {
  return {
    population: "toy_order@1 fulfiller=toy_agent@1#0000",
    contract: { name: "toy_order", version: 1 },
    source: { kind: "fulfiller", name: "toy_agent", version: 1, configHash: "0000" },
    rung: "assist",
    readAt: "2026-03-02T09:00:00.000Z",
    agreement: [row("person")],
    carryover: {
      from: [],
      agentView: "no_earlier_version",
      counts: false,
      replayed: 0,
      line: "No earlier version.",
    },
    moved: [],
    unread: { unchecked: [], unjudged: [] },
    coverage: { checked: [], unchecked: [] },
    ruleOfThree: [
      { agreement: 0.9, cleanRuns: 29 },
      { agreement: 0.95, cleanRuns: 59 },
    ],
    recency: {
      firstRun: undefined,
      lastRun: undefined,
      lastReview: undefined,
      callout: undefined,
      clientVersions: [],
    },
    beside: [],
    corrections: [],
    rejects: [],
    rates: [],
    decisions: [],
    ...overrides,
  } as PromotionCase;
}

describe("readCase", () => {
  it("counts an automated reviewer's agreement for, and the lack of a person's against", () => {
    const read = readCase(
      sampleCase({
        agreement: [row("person"), row("automated", { clean: 10, agreed: 10, lowerBound: 0.741 })],
        unread: { unchecked: [], unjudged: [{ reviewer: "automated", fields: ["note"] }] },
      }),
    );
    expect(read.for).toEqual([
      "Every one of 10 clean runs was approved unchanged by the automated reviewer; agreement is at least 74.1% at 95% confidence, where 95.0% takes 59 clean runs, all agreed.",
    ]);
    expect(read.against).toEqual([
      "No person reviewed a clean run: the agreement is the automated reviewer's alone, against right values labeled before the runs, and never pooled with a person's.",
      "Auto would settle fields unread (not judged by the automated reviewer: note).",
    ]);
    expect(read.automated).toEqual({ clean: 10, agreed: 10, lowerBound: 0.741 });
  });

  it("counts a corrected clean run against, naming its fields", () => {
    const read = readCase(
      sampleCase({
        agreement: [
          row("person", {
            clean: 3,
            agreed: 2,
            lowerBound: 0.1,
            disagreed: [
              {
                runId: "run-002",
                startedAt: "2026-03-01T09:00:00.000Z",
                action: "correct",
                fields: ["total"],
                evidence: "live",
              },
            ],
          }),
        ],
        unread: { unchecked: ["note"], unjudged: [] },
      }),
    );
    expect(read.for).toEqual([]);
    expect(read.against).toEqual([
      "1 of 3 clean runs were corrected or rejected by people (total 1), and auto would have settled them as the agent left them; agreement is at least 10.0% at 95% confidence, where 95.0% takes 59 clean runs, all agreed.",
      "Auto would settle fields unread (checked by nothing: note).",
    ]);
  });

  it("claims nothing about judged fields when no run was clean", () => {
    const read = readCase(sampleCase({ agreement: [row("person"), row("automated")] }));
    expect(read.for).toEqual([]);
    expect(read.against).toEqual([
      "No person reviewed a clean run, so there's no agreement to read.",
      "No reviewed run was clean, so auto would have settled none of them.",
    ]);
  });

  it("shows a previous version beside with its moved count, and a withdrawn correction", () => {
    const read = readCase(
      sampleCase({
        agreement: [row("person", { clean: 1, agreed: 1, lowerBound: 0.05 })],
        beside: [
          {
            population: "toy_order@0 fulfiller=toy_agent@1#0000",
            why: "previous_version",
            agreement: [row("automated", { clean: 4, agreed: 4 })],
            moved: 3,
          },
        ],
        corrections: [
          {
            runId: "run-001",
            startedAt: "2026-03-01T09:00:00.000Z",
            reviewer: { kind: "automated", name: "known-values" },
            reviewedAt: "2026-03-01T09:01:00.000Z",
            field: "total",
            after: 1,
            evidence: "live",
            withdrawn: "The input doesn't determine it.",
          },
        ],
      }),
    );
    expect(read.against).toContain(
      "toy_order@0 is shown beside, never pooled, because the agent's view changed since that version: 4 of 4 clean runs agreed there; judged again under this version, 3 of its reviewed runs move.",
    );
    expect(read.for).toContain(
      "1 correction was made against labels withdrawn after the run; the case shows it and doesn't count it.",
    );
  });
});

describe("the promotion cases on the committed eval ledgers", () => {
  it("builds one case per population, each hashed as promote would hash it", async () => {
    const files = await committedPromotionFiles();
    const results = resultsSchema.parse(JSON.parse(readFileSync(files.resultsFile, "utf8"))).runs;
    const { report, cases } = await promotionCases({ ...files, results });
    expect(report.populations.map((p) => p.population)).toEqual(
      cases.map((shown) => shown.population),
    );
    expect(new Set(cases.map((shown) => shown.population))).toEqual(
      new Set(results.map((result) => result.population)),
    );
    for (const [index, shown] of cases.entries()) {
      expect(report.populations[index]?.caseHash).toBe(caseHash(shown));
      expect(shown.readAt).toBe(report.at);
    }
  });

  it("fails on a stale report and --write rewrites it", async () => {
    const dir = tempDir();
    const files = {
      ...(await committedPromotionFiles()),
      reportFile: join(dir, "results.json"),
      markdownFile: join(dir, "report.md"),
    };
    expect((await promotionCommand(files, [])).exitCode).toBe(1);
    expect((await promotionCommand(files, ["--write"])).exitCode).toBe(0);
    expect(readFileSync(files.markdownFile, "utf8")).toContain(
      "# Promotion cases on the eval ledgers",
    );
    expect((await promotionCommand(files, [])).exitCode).toBe(0);
    expect((await promotionCommand(files, ["--force"])).exitCode).toBe(2);
  });
});
