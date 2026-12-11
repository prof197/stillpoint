import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgreementRow,
  blindLabelsSchema,
  caseHash,
  defineContract,
  MemoryLedger,
  type PromotionCase,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadReplays } from "../agent/replay-files.ts";
import { resultsSchema } from "../agent/results.ts";
import { FORMAT_TIMEOUT_MS } from "../format.ts";
import { tempDirs, writeEvalRuns } from "../replay/test-runs.ts";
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

  it("reads a scale question's agreement exactly and within its tolerance", () => {
    const read = readCase(
      sampleCase({
        judgment: {
          model: { provider: "anthropic", id: "model-a" },
          questions: [],
          agreement: [
            {
              from: "person",
              questions: [
                {
                  question: "warmth",
                  agreed: { count: 1, of: 4 },
                  withinTolerance: { tolerance: 1, agreed: { count: 3, of: 4 } },
                  overruled: [{ kind: "review", runId: "run-004", reviewSeq: 5 }],
                },
                { question: "thanks", agreed: { count: 4, of: 4 }, overruled: [] },
              ],
              unmatched: [],
            },
          ],
          overruled: [],
          unvarying: [],
        },
      }),
    );
    expect(read.for).toContain(
      "People's answers in review agreed with the model's per question: warmth 1/4 (3/4 within 1), thanks 4/4.",
    );
  });

  it("counts a question whose answers never vary against", () => {
    const read = readCase(
      sampleCase({
        judgment: {
          model: { provider: "anthropic", id: "model-a" },
          questions: [],
          agreement: [{ from: "person", questions: [], unmatched: [] }],
          overruled: [],
          unvarying: [{ question: "thanks", answer: true, runs: 12 }],
        },
      }),
    );
    expect(read.against).toContain(
      "The model answered thanks yes in all 12 runs, so it tells no work apart: a default to tune.",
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
    // Each recorded population, and its contract's latest version's when that's later.
    const latest = (population: string) => {
      const [head = "", ...rest] = population.split(" ");
      const name = head.slice(0, head.lastIndexOf("@"));
      const version = Math.max(
        ...files.contracts.filter((c) => c.name === name).map((c) => c.version),
      );
      return [`${name}@${version}`, ...rest].join(" ");
    };
    // And each committed replay pass's, whose agent may have no live run on its contract.
    const passes = new MemoryLedger();
    if (files.replaysDir === undefined) throw new Error("No committed replays to read");
    await loadReplays(files.replaysDir, passes);
    const replayed = (await passes.replayRecords()).map((r) =>
      r.population.replace(/ replay$/, ""),
    );
    expect(new Set(cases.map((shown) => shown.population))).toEqual(
      new Set([
        ...results.flatMap((result) => [result.population, latest(result.population)]),
        ...replayed,
      ]),
    );
    for (const [index, shown] of cases.entries()) {
      expect(report.populations[index]?.caseHash).toBe(caseHash(shown));
      expect(shown.readAt).toBe(report.at);
    }
  });

  // It builds every case from the committed ledgers four times: about 1.7s alone, 3.2s beside
  // the rest of a full check, so Vitest's 5s default failed it under load. The limit sits past
  // the formatter's worst case, a hang retried once, so only a real hang can fail it.
  it("fails on a stale report and --write rewrites it", {
    timeout: 4 * FORMAT_TIMEOUT_MS,
  }, async () => {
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

describe("the promotion cases with a judgment added", () => {
  /** The toy runs' contract a version later, adding only a judgment, which the agent never sees. */
  async function judgedRuns() {
    const runs = await writeEvalRuns(tempDir());
    const v1 = runs.example.contract;
    const v2 = defineContract({
      ...v1,
      version: v1.version + 1,
      judgment: {
        model: { provider: "anthropic", id: "model-a" },
        questions: {
          fewest: {
            ask: "Do the transfers settle the trip in as few payments as they could?",
            covers: ["transfers"],
            answer: z.boolean(),
          },
        },
        judge: () => [],
      },
    });
    return { ...runs, contracts: [v1, v2], earlier: v1.version, later: v2.version };
  }

  it("builds the later version's case, judging earlier runs with the answers given", async () => {
    const { ledgersDir, results, contracts, later: version } = await judgedRuns();
    const { cases, report } = await promotionCases({
      results,
      ledgersDir,
      contracts,
      answers: () => ({ fewest: true }),
    });
    const later = cases.filter((shown) => shown.contract.version === version);
    expect(later.length).toBeGreaterThan(0);
    for (const shown of later) {
      expect(shown.judgment?.questions.map((question) => question.answers)).toEqual(["yes / no"]);
      expect(shown.carryover.unanswered).toBe(0);
      expect(shown.carryover.replayed).toBeGreaterThan(0);
      const summary = report.populations.find((p) => p.population === shown.population);
      expect(summary?.finished).toBe(0);
      expect(summary?.against.join(" ")).not.toContain("left unfinished by provider errors");
      // The automated reviewer gives no answers, so nothing measures the judgment yet.
      expect(summary?.against).toContain(
        "The judgment's agreement with people is unmeasured: no review or blind label has answered its questions yet.",
      );
    }
  });

  it("doesn't count earlier runs no answers were given for, and says so", async () => {
    const { ledgersDir, results, contracts, later: version } = await judgedRuns();
    const { cases, report } = await promotionCases({ results, ledgersDir, contracts });
    const later = cases.filter((shown) => shown.contract.version === version);
    expect(later.length).toBeGreaterThan(0);
    for (const shown of later) {
      // Only a run a blocker stopped needs no answers, and it never counts as clean.
      expect(shown.agreement.every((row) => row.replayed === 0)).toBe(true);
      expect(shown.carryover.unanswered).toBeGreaterThan(0);
      expect(shown.carryover.line).toContain(
        `counted: no answers to version ${version}'s judgment`,
      );
      const summary = report.populations.find((p) => p.population === shown.population);
      expect(summary?.against.join(" ")).toContain(
        "counted: no answers to the judgment were recorded",
      );
    }
  });

  it("shows blind labels on their own row, read for and against", async () => {
    const { ledgersDir, results, contracts, earlier, later } = await judgedRuns();
    const key = (n: number) => n.toString(16).padStart(64, "0");
    const labels = blindLabelsSchema.parse({
      labeledBy: "Riley Example",
      at: "2026-06-02T09:00:00Z",
      contract: { name: "expense_split", version: later },
      labels: [1, 2, 3, 4].map((n) => ({ key: key(n), answers: { fewest: n === 1 } })),
    });
    const { cases, report } = await promotionCases({
      results,
      ledgersDir,
      contracts,
      answers: () => ({ fewest: true }),
      blindLabels: [labels],
    });
    const shown = cases.find((candidate) => candidate.contract.version === later);
    const row = shown?.judgment?.agreement.find((r) => r.from === "blind_labels");
    expect(row?.questions).toEqual([
      {
        question: "fewest",
        agreed: { count: 1, of: 4 },
        overruled: [2, 3, 4].map((n) => ({ kind: "label", key: key(n) })),
      },
    ]);
    const summary = report.populations.find((p) => p.population === shown?.population);
    expect(summary?.against.join(" ")).not.toContain("unmeasured");
    expect(summary?.against).toContain(
      "Riley Example's blind labels agreed with the model's per question: fewest 1/4; overruled often enough to reword or drop: fewest.",
    );
    // The earlier version has no judgment, so its cases say nothing about one.
    const before = cases.find((candidate) => candidate.contract.version === earlier);
    expect(before?.judgment).toBeUndefined();
  });
});
