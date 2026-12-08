import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, judgmentRequest, scale } from "../contract/index.ts";
import { type LedgerEvent, MemoryLedger, populationKey, type Reviewer } from "../ledger/index.ts";
import { type AnswerAgreement, labelAgreement, reviewAgreement } from "./agreement.ts";
import { formatAgreement, formatStats } from "./format.ts";
import { type BlindLabels, blindLabelsSchema } from "./labels.ts";
import { readingsOf } from "./readings/readings.ts";
import { DEFAULT_READING_THRESHOLDS } from "./readings/types.ts";
import { statsOf } from "./stats.ts";

const contract = defineContract({
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "A short thank-you note.",
  input: z.object({ id: z.string() }),
  fields: { note: derived(z.string()), amount: derived(z.number()) },
  checks: [],
  judgment: {
    model: { provider: "anthropic", id: "model-a" },
    questions: {
      thanks: { ask: "Does it thank the person?", covers: ["note"], answer: z.boolean() },
      tone: {
        ask: "What is its tone?",
        covers: ["note"],
        answer: z.enum(["formal", "warm", "cold"]),
      },
    },
    judge: () => [],
  },
});

const unjudged = defineContract({
  name: "toy_plain",
  version: 1,
  source: import.meta.url,
  description: "A note nobody judges.",
  input: z.object({ id: z.string() }),
  fields: { note: derived(z.string()) },
  checks: [],
});

const AT = "2026-09-01T12:00:00.000Z";
const population = populationKey({ contract: { name: "toy_note", version: 1 } });
const agent = { kind: "agent" } as const;
const model = { kind: "automated", name: "anthropic/model-a" } as const;
const at = (minute: number) => new Date(Date.UTC(2026, 7, 1, 9, minute)).toISOString();

/** The key the toy contract's judgment puts about a note, with no sources cited. */
const keyOf = (note: string) =>
  judgmentRequest(contract, { values: { note, amount: 10 }, citations: {} }, { sources: [] }).key;

interface JudgedRun {
  readonly runId: string;
  readonly note: string;
  /** The model's answers, or an error when the call failed; none records no judged event. */
  readonly model?: Readonly<Record<string, unknown>> | { readonly error: string };
  readonly cached?: boolean;
  readonly costUsd?: number;
  readonly review?: { readonly by: Reviewer; readonly answers?: Record<string, unknown> };
  readonly contractRef?: { readonly name: string; readonly version: number };
}

/** One run as the loop records a judged submit: start, offer, judged, submitted, review. */
async function record(ledger: MemoryLedger, spec: JudgedRun): Promise<void> {
  const ref = spec.contractRef ?? { name: "toy_note", version: 1 };
  const draft = { values: { note: spec.note, amount: 10 }, citations: {} };
  const events: LedgerEvent[] = [
    {
      type: "run_started",
      runId: spec.runId,
      at: at(0),
      by: agent,
      contract: ref,
      stillpoint: "0.4.0",
      input: { id: spec.runId },
      population: populationKey({ contract: ref }),
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
    },
    {
      type: "offer_made",
      runId: spec.runId,
      at: at(1),
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    },
  ];
  if (spec.model !== undefined) {
    const failed = "error" in spec.model && typeof spec.model.error === "string";
    events.push({
      type: "judged",
      runId: spec.runId,
      at: at(2),
      by: model,
      offerSeq: 2,
      model: { provider: "anthropic", id: "model-a" },
      key: keyOf(spec.note),
      result: failed
        ? { ok: false, error: String(spec.model.error) }
        : {
            ok: true,
            answers: spec.model as Record<string, never>,
            cached: spec.cached ?? false,
          },
      costUsd: spec.costUsd ?? 0,
    });
  }
  events.push({
    type: "submitted",
    runId: spec.runId,
    at: at(3),
    by: agent,
    mode: "complete",
    offerSeq: 2,
    result: "review",
    reasons: [{ kind: "assist" }],
    ...(spec.model === undefined ? {} : { judgment: { judgedSeq: 3, findings: [] } }),
  });
  if (spec.review !== undefined) {
    events.push({
      type: "reviewed",
      runId: spec.runId,
      at: at(4),
      by: spec.review.by,
      action: "approve",
      offerSeq: 2,
      verdicts: [],
      changes: [],
      ...(spec.review.answers === undefined
        ? {}
        : { answers: spec.review.answers as Record<string, never> }),
    });
  }
  for (const event of events) await ledger.append(event);
}

const person = (name: string): Reviewer => ({ kind: "person", name });
const AUTOMATED: Reviewer = { kind: "automated", name: "known-values" };

describe("judgment cost", () => {
  it("adds up each population's judged events: calls, cache hits, failures and cost", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, { runId: "run-001", note: "a", model: { thanks: true }, costUsd: 0.02 });
    await record(ledger, {
      runId: "run-002",
      note: "b",
      model: { thanks: true },
      cached: true,
      costUsd: 0,
    });
    await record(ledger, {
      runId: "run-003",
      note: "c",
      model: { error: "The provider timed out." },
      costUsd: 0.01,
    });
    await record(ledger, { runId: "run-004", note: "d" });

    const report = await statsOf(ledger, { at: AT, contracts: [contract] });
    const cost = report.populations[0]?.judgmentCost;
    expect(cost).toEqual({
      calls: 3,
      cached: 1,
      failed: 1,
      judgedRuns: 3,
      totalUsd: 0.03,
      perRunUsd: 0.0075,
    });
    const lines = formatStats(report);
    expect(lines).toContain("    cost                    $0.0300 in all, $0.0075 per run");
    expect(lines).toContain("    calls                   3 in 3 runs: 1 from a cache, 1 failed");
  });

  it("reports nothing about a judgment for a contract without one", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      note: "a",
      contractRef: { name: "toy_plain", version: 1 },
    });
    const report = await statsOf(ledger, { at: AT, contracts: [unjudged] });
    expect(report.populations[0]?.judgmentCost.calls).toBe(0);
    expect(report.populations[0]?.answerAgreement).toEqual([]);
    expect(formatStats(report).some((line) => line.includes("Judgment"))).toBe(false);
  });
});

describe("agreement with the model's answers", () => {
  it("compares each answer one question at a time, people and automated apart", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      note: "a",
      model: { thanks: true, tone: "warm" },
      review: { by: person("Ada"), answers: { thanks: true, tone: "formal" } },
    });
    await record(ledger, {
      runId: "run-002",
      note: "b",
      model: { thanks: false, tone: "cold" },
      review: { by: person("Ada"), answers: { thanks: false, tone: "cold" } },
    });
    // A question the person left blank is never counted against either side.
    await record(ledger, {
      runId: "run-003",
      note: "c",
      model: { thanks: true, tone: "warm" },
      review: { by: person("Ben"), answers: { thanks: true } },
    });
    await record(ledger, {
      runId: "run-004",
      note: "d",
      model: { thanks: true, tone: "warm" },
      review: { by: AUTOMATED, answers: { thanks: false, tone: "warm" } },
    });
    // A review without answers says nothing about the questions.
    await record(ledger, {
      runId: "run-005",
      note: "e",
      model: { thanks: true, tone: "warm" },
      review: { by: person("Ada") },
    });

    const report = await statsOf(ledger, { at: AT, contracts: [contract] });
    expect(report.populations[0]?.answerAgreement).toEqual([
      {
        from: "person",
        questions: [
          { question: "thanks", agreed: { count: 3, of: 3 }, overruled: [] },
          {
            question: "tone",
            agreed: { count: 1, of: 2 },
            overruled: [{ kind: "review", runId: "run-001", reviewSeq: 5 }],
          },
        ],
        unmatched: [],
      },
      {
        from: "automated",
        questions: [
          {
            question: "thanks",
            agreed: { count: 0, of: 1 },
            overruled: [{ kind: "review", runId: "run-004", reviewSeq: 5 }],
          },
          { question: "tone", agreed: { count: 1, of: 1 }, overruled: [] },
        ],
        unmatched: [],
      },
    ]);
    const lines = formatStats(report);
    expect(lines).toContain("    Agreement with the model, answers in a person's reviews");
    expect(lines).toContain("      thanks  agreed 3 of 3 (100%)");
    expect(lines).toContain("      tone    agreed 1 of 2 (50%)");
    expect(lines).toContain("    Agreement with the model, answers in automated reviews");
  });

  it("calls agreement unmeasured, not zero, while no review has answered", () => {
    const [row] = reviewAgreement(contract, [], () => undefined);
    expect(row?.questions.every((question) => question.agreed.of === 0)).toBe(true);
    expect(formatAgreement(row as AnswerAgreement, "  ")).toEqual([
      "  Agreement with the model, answers in a person's reviews: unmeasured, with no answers to compare yet",
    ]);
  });

  it("an answer the question doesn't take agrees with nothing", () => {
    const events = [
      ["run-001", { thanks: true, tone: "warm" }, { thanks: "yes", tone: "warm" }],
    ] as const;
    const runs = events.map(([runId, modelAnswers, personAnswers]) => [
      {
        type: "run_started" as const,
        runId,
        at: at(0),
        by: agent,
        contract: { name: "toy_note", version: 1 },
        stillpoint: "0.4.0",
        input: { id: runId },
        population,
        blockedSubmitLimit: 3,
        idleLimitHours: 24,
        seq: 1,
      },
      {
        type: "judged" as const,
        runId,
        at: at(2),
        by: model,
        offerSeq: 2,
        model: { provider: "anthropic", id: "model-a" },
        key: keyOf("a"),
        result: { ok: true as const, answers: modelAnswers, cached: false },
        costUsd: 0,
        seq: 2,
      },
      {
        type: "submitted" as const,
        runId,
        at: at(3),
        by: agent,
        mode: "complete" as const,
        result: "review" as const,
        reasons: [],
        judgment: { judgedSeq: 2, findings: [] },
        seq: 3,
      },
      {
        type: "reviewed" as const,
        runId,
        at: at(4),
        by: person("Ada"),
        action: "approve" as const,
        verdicts: [],
        changes: [],
        answers: personAnswers,
        seq: 4,
      },
    ]);
    const [row] = reviewAgreement(contract, runs, () => undefined);
    expect(row?.questions.map((q) => [q.question, q.agreed])).toEqual([
      ["thanks", { count: 0, of: 1 }],
      ["tone", { count: 1, of: 1 }],
    ]);
  });

  it("falls back on answers kept by key when the submit's call failed", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      note: "a",
      model: { error: "The provider timed out." },
      review: { by: person("Ada"), answers: { thanks: true, tone: "warm" } },
    });
    await record(ledger, {
      runId: "run-002",
      note: "b",
      review: { by: person("Ada"), answers: { thanks: true, tone: "warm" } },
    });
    await record(ledger, {
      runId: "run-003",
      note: "c",
      review: { by: person("Ada"), answers: { thanks: true } },
    });
    const kept = new Map([
      [keyOf("a"), { thanks: true, tone: "cold" }],
      [keyOf("b"), { thanks: true, tone: "warm" }],
    ]);
    const report = await statsOf(ledger, {
      at: AT,
      contracts: [contract],
      answers: (key) => kept.get(key),
    });
    const [row] = report.populations[0]?.answerAgreement ?? [];
    expect(row?.questions.map((q) => [q.question, q.agreed])).toEqual([
      ["thanks", { count: 2, of: 2 }],
      ["tone", { count: 1, of: 2 }],
    ]);
    // No answers anywhere for the third run's request: listed, not dropped.
    expect(row?.unmatched).toEqual([{ kind: "review", runId: "run-003", reviewSeq: 4 }]);
    expect(formatStats(report)).toContain("      unmatched, no model answers recorded: run-003.4");
  });

  it("warns, rather than guessing, when reviews answer questions but no contract is given", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      note: "a",
      model: { thanks: true, tone: "warm" },
      review: { by: person("Ada"), answers: { thanks: true, tone: "warm" } },
    });
    const report = await statsOf(ledger, { at: AT });
    const stats = report.populations[0];
    expect(stats?.answerAgreement).toEqual([]);
    expect(stats?.warnings).toEqual([
      "Reviews here answer judgment questions, but toy_note@1 wasn't given, so their agreement with the model can't be worked out: it compares each answer by its question's kind.",
    ]);
    expect(stats?.readings.unread.map((unread) => unread.kind)).toContain("overruled_question");
  });
});

const labelFile = (labels: BlindLabels["labels"]): BlindLabels =>
  blindLabelsSchema.parse({
    labeledBy: "Riley Example",
    at: "2026-08-20T10:00:00Z",
    contract: { name: "toy_note", version: 1 },
    labels,
  });

describe("blind labels", () => {
  it("parses a label file, and refuses one that labels a key twice", () => {
    const key = keyOf("a");
    expect(labelFile([{ key, answers: { thanks: true } }]).labels).toHaveLength(1);
    const twice = blindLabelsSchema.safeParse({
      labeledBy: "Riley Example",
      at: "2026-08-20T10:00:00Z",
      contract: { name: "toy_note", version: 1 },
      labels: [
        { key, answers: { thanks: true } },
        { key, answers: { thanks: false } },
      ],
    });
    expect(twice.success).toBe(false);
    expect(twice.error?.issues[0]?.message).toBe("is labeled more than once");
  });

  it("compares each label with the model's answers for its key, listing unmatched keys", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, { runId: "run-001", note: "a", model: { thanks: true, tone: "warm" } });
    const cached = new Map([[keyOf("b"), { thanks: false, tone: "cold" }]]);
    const labels = labelFile([
      { key: keyOf("a"), answers: { thanks: true, tone: "formal" } },
      { key: keyOf("b"), answers: { thanks: false, tone: "cold" } },
      { key: keyOf("z"), answers: { thanks: true, tone: "warm" } },
    ]);
    const report = await statsOf(ledger, {
      at: AT,
      contracts: [contract],
      answers: (key) => cached.get(key),
      blindLabels: [labels],
    });
    expect(report.blindLabels).toEqual([
      {
        contract: { name: "toy_note", version: 1 },
        agreement: {
          from: "blind_labels",
          labeledBy: "Riley Example",
          labeledAt: "2026-08-20T10:00:00Z",
          questions: [
            { question: "thanks", agreed: { count: 2, of: 2 }, overruled: [] },
            {
              question: "tone",
              agreed: { count: 1, of: 2 },
              overruled: [{ kind: "label", key: keyOf("a") }],
            },
          ],
          unmatched: [{ kind: "label", key: keyOf("z") }],
        },
      },
    ]);
    // Labels are their own row, never pooled with the population's reviews.
    expect(report.populations[0]?.answerAgreement[0]?.questions[0]?.agreed).toEqual({
      count: 0,
      of: 0,
    });
    const lines = formatStats(report);
    expect(lines).toContain("Blind labels, never pooled with reviews");
    expect(lines).toContain(
      "    Agreement with the model, blind labels by Riley Example at 2026-08-20T10:00:00Z",
    );
    expect(lines).toContain(
      `      unmatched, no model answers recorded: ${keyOf("z").slice(0, 12)}`,
    );
  });

  it("needs the contract version the labels answer", async () => {
    const labels = labelFile([{ key: keyOf("a"), answers: { thanks: true } }]);
    await expect(
      statsOf(new MemoryLedger(), { at: AT, contracts: [unjudged], blindLabels: [labels] }),
    ).rejects.toThrow("give that contract to compare them");
    expect(() => labelAgreement(unjudged, labels, () => undefined)).toThrow(
      "toy_note@1's questions, not toy_plain@1's",
    );
  });
});

describe("the overruled-question reading", () => {
  /** Five reviewed runs where people overrule the tone answer in `overruled` of them. */
  async function ledgerWith(overruled: number): Promise<MemoryLedger> {
    const ledger = new MemoryLedger();
    for (let i = 0; i < 5; i++) {
      await record(ledger, {
        runId: `run-00${i + 1}`,
        note: `note ${i}`,
        model: { thanks: true, tone: "warm" },
        review: {
          by: person("Ada"),
          answers: { thanks: true, tone: i < overruled ? "cold" : "warm" },
        },
      });
    }
    return ledger;
  }

  it("flags a question people overrule at least as often as the default threshold", async () => {
    expect(DEFAULT_READING_THRESHOLDS.overruledQuestion).toEqual({ minCount: 3, minShare: 0.25 });
    const report = await readingsOf(await ledgerWith(3), { at: AT, contracts: [contract] });
    expect(report.populations[0]?.found).toEqual([
      {
        kind: "overruled_question",
        population,
        question: "tone",
        from: "reviews",
        overruled: { count: 3, of: 5 },
        runIds: ["run-001", "run-002", "run-003"],
        keys: [],
      },
    ]);
    const stats = await statsOf(await ledgerWith(3), { at: AT, contracts: [contract] });
    const lines = formatStats(stats);
    expect(lines).toContain(
      "    question tone: a person's answer in review differed from the model's in 3 of 5 (60%) answers; reword it or drop it",
    );
    expect(lines).toContain("      runs run-001, run-002, run-003");
  });

  it("stays quiet below the threshold, and a caller can replace it", async () => {
    const quiet = await readingsOf(await ledgerWith(2), { at: AT, contracts: [contract] });
    expect(quiet.populations[0]?.found).toEqual([]);
    const strict = await readingsOf(await ledgerWith(2), {
      at: AT,
      contracts: [contract],
      thresholds: { overruledQuestion: { minCount: 2, minShare: 0.4 } },
    });
    expect(strict.populations[0]?.found.map((reading) => reading.kind)).toEqual([
      "overruled_question",
    ]);
  });

  it("reads blind labels on their own, linking the keys behind it", async () => {
    const ledger = new MemoryLedger();
    const notes = ["a", "b", "c", "d"];
    for (const [i, note] of notes.entries()) {
      await record(ledger, {
        runId: `run-00${i + 1}`,
        note,
        model: { thanks: true, tone: "warm" },
        // One person's review agrees every time: pooled with the labels it would hide them.
        review: { by: person("Ada"), answers: { thanks: true, tone: "warm" } },
      });
    }
    const labels = labelFile(
      notes.map((note, i) => ({
        key: keyOf(note),
        answers: { thanks: i === 0, tone: "warm" },
      })),
    );
    const report = await readingsOf(ledger, {
      at: AT,
      contracts: [contract],
      blindLabels: [labels],
    });
    expect(report.populations[0]?.found).toEqual([
      {
        kind: "overruled_question",
        population,
        question: "thanks",
        from: "blind_labels",
        labeledBy: "Riley Example",
        overruled: { count: 3, of: 4 },
        runIds: [],
        keys: [keyOf("b"), keyOf("c"), keyOf("d")],
      },
    ]);
  });
});

/** A scale question beside a yes/no one, so one row shows both kinds of agreement. */
const scaled = defineContract({
  name: "toy_scaled",
  version: 1,
  source: import.meta.url,
  description: "A note judged for warmth on a scale.",
  input: z.object({ id: z.string() }),
  fields: { note: derived(z.string()), amount: derived(z.number()) },
  checks: [],
  judgment: {
    model: { provider: "anthropic", id: "model-a" },
    questions: {
      warmth: {
        ask: "How warm is the note?",
        criteria: "Warmth is how personally the note speaks to its reader.",
        covers: ["note"],
        answer: scale({
          from: 1,
          to: 5,
          levels: { 1: "Cold", 2: "Cool", 3: "Plain", 4: "Warm", 5: "Glowing" },
          tolerance: 1,
        }),
      },
      thanks: {
        ask: "Does it thank the person?",
        criteria: "It thanks the reader in so many words.",
        covers: ["note"],
        answer: z.boolean(),
      },
    },
    judge: () => [],
  },
});
const scaledRef = { name: "toy_scaled", version: 1 };
const scaledPopulation = populationKey({ contract: scaledRef });
const scaledKeyOf = (note: string) =>
  judgmentRequest(scaled, { values: { note, amount: 10 }, citations: {} }, { sources: [] }).key;

/** Reviewed runs of the scaled contract: the model says warmth 4, each person what's given. */
async function scaledLedger(
  warmth: readonly number[],
  by: (index: number) => Reviewer = () => person("Ada"),
): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  for (const [i, answer] of warmth.entries()) {
    await record(ledger, {
      runId: `run-00${i + 1}`,
      note: `note ${i}`,
      contractRef: scaledRef,
      model: { warmth: 4, thanks: true },
      review: { by: by(i), answers: { warmth: answer, thanks: true } },
    });
  }
  return ledger;
}

describe("agreement within a scale's tolerance", () => {
  it("counts exact matches and matches within the tolerance, and overrules only beyond it", async () => {
    // Against the model's 4: one exact, two a level off either way, one two levels off.
    const report = await statsOf(await scaledLedger([4, 3, 5, 2]), {
      at: AT,
      contracts: [scaled],
    });
    expect(report.populations[0]?.answerAgreement).toEqual([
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
    ]);
    const lines = formatStats(report);
    expect(lines).toContain("      warmth  agreed 1 of 4 (25%) exactly, 3 of 4 (75%) within 1");
    expect(lines).toContain("      thanks  agreed 4 of 4 (100%)");
  });

  it("gives a 0-tolerance question no within-tolerance count, its row as it always was", async () => {
    const report = await statsOf(await scaledLedger([4, 3]), { at: AT, contracts: [scaled] });
    const thanks = report.populations[0]?.answerAgreement[0]?.questions[1];
    expect(thanks?.question).toBe("thanks");
    expect(thanks !== undefined && Object.hasOwn(thanks, "withinTolerance")).toBe(false);
    expect(formatStats(report).filter((line) => line.includes("within"))).toEqual([
      "      warmth  agreed 1 of 2 (50%) exactly, 2 of 2 (100%) within 1",
    ]);
  });

  it("does the same for the automated reviewer's row", async () => {
    const report = await statsOf(
      await scaledLedger([4, 5, 1], (i) => (i === 0 ? person("Ada") : AUTOMATED)),
      { at: AT, contracts: [scaled] },
    );
    const automated = report.populations[0]?.answerAgreement[1];
    expect(automated?.from).toBe("automated");
    expect(automated?.questions[0]).toEqual({
      question: "warmth",
      agreed: { count: 0, of: 2 },
      withinTolerance: { tolerance: 1, agreed: { count: 1, of: 2 } },
      overruled: [{ kind: "review", runId: "run-003", reviewSeq: 5 }],
    });
  });

  it("does the same for blind labels", () => {
    const labels = blindLabelsSchema.parse({
      labeledBy: "Riley Example",
      at: "2026-08-20T10:00:00Z",
      contract: scaledRef,
      labels: [
        { key: scaledKeyOf("a"), answers: { warmth: 4, thanks: true } },
        { key: scaledKeyOf("b"), answers: { warmth: 3, thanks: true } },
        { key: scaledKeyOf("c"), answers: { warmth: 1, thanks: false } },
      ],
    });
    const model = new Map(
      ["a", "b", "c"].map((note) => [scaledKeyOf(note), { warmth: 4, thanks: true }]),
    );
    const row = labelAgreement(scaled, labels, (key) => model.get(key));
    expect(row.questions).toEqual([
      {
        question: "warmth",
        agreed: { count: 1, of: 3 },
        withinTolerance: { tolerance: 1, agreed: { count: 2, of: 3 } },
        overruled: [{ kind: "label", key: scaledKeyOf("c") }],
      },
      {
        question: "thanks",
        agreed: { count: 2, of: 3 },
        overruled: [{ kind: "label", key: scaledKeyOf("c") }],
      },
    ]);
  });

  it("reads a scale question as overruled only by answers beyond its tolerance", async () => {
    // Every answer differs from the model's 4, but each is within a level: none overrules it.
    const near = await readingsOf(await scaledLedger([3, 5, 3, 5]), {
      at: AT,
      contracts: [scaled],
    });
    expect(near.populations[0]?.found).toEqual([]);

    const far = await scaledLedger([2, 1, 2, 3]);
    const report = await readingsOf(far, { at: AT, contracts: [scaled] });
    expect(report.populations[0]?.found).toEqual([
      {
        kind: "overruled_question",
        population: scaledPopulation,
        question: "warmth",
        from: "reviews",
        overruled: { count: 3, of: 4 },
        tolerance: 1,
        runIds: ["run-001", "run-002", "run-003"],
        keys: [],
      },
    ]);
    const lines = formatStats(await statsOf(far, { at: AT, contracts: [scaled] }));
    expect(lines).toContain(
      "    question warmth: a person's answer in review differed from the model's by more than 1 in 3 of 4 (75%) answers; reword it or drop it",
    );
  });
});

describe("the unvarying-question reading", () => {
  const runId = (i: number) => `run-${String(i + 1).padStart(3, "0")}`;

  /** One run per entry, each judged once with those answers and left unreviewed. */
  async function judgedLedger(
    answers: readonly Readonly<Record<string, unknown>>[],
    contractRef?: { readonly name: string; readonly version: number },
  ): Promise<MemoryLedger> {
    const ledger = new MemoryLedger();
    for (const [i, model] of answers.entries()) {
      await record(ledger, {
        runId: runId(i),
        note: `note ${i}`,
        model,
        ...(contractRef === undefined ? {} : { contractRef }),
      });
    }
    return ledger;
  }

  /** `count` runs answering thanks yes, their tone varying, so only thanks never varies. */
  const thanksAlways = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      thanks: true,
      tone: i % 2 === 0 ? "warm" : "cold",
    }));

  /** A second offer judged and submitted after a run's first, as a revision would be. */
  async function judgeAgain(
    ledger: MemoryLedger,
    id: string,
    answers: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const draft = { values: { note: "revised", amount: 10 }, citations: {} };
    const offer = await ledger.append({
      type: "offer_made",
      runId: id,
      at: at(5),
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    });
    const judged = await ledger.append({
      type: "judged",
      runId: id,
      at: at(6),
      by: model,
      offerSeq: offer.seq,
      model: { provider: "anthropic", id: "model-a" },
      key: keyOf("revised"),
      result: { ok: true, answers: answers as Record<string, never>, cached: false },
      costUsd: 0,
    });
    await ledger.append({
      type: "submitted",
      runId: id,
      at: at(7),
      by: agent,
      mode: "complete",
      offerSeq: offer.seq,
      result: "review",
      reasons: [{ kind: "assist" }],
      judgment: { judgedSeq: judged.seq, findings: [] },
    });
  }

  it("flags a question answered the same in exactly 10 runs, linking every one", async () => {
    expect(DEFAULT_READING_THRESHOLDS.unvaryingQuestion).toEqual({ minRuns: 10 });
    const ledger = await judgedLedger(thanksAlways(10));
    const report = await readingsOf(ledger, { at: AT, contracts: [contract] });
    const runIds = Array.from({ length: 10 }, (_, i) => runId(i));
    expect(report.populations[0]?.found).toEqual([
      {
        kind: "unvarying_question",
        population,
        question: "thanks",
        answer: true,
        runs: 10,
        runIds,
      },
    ]);
    const lines = formatStats(await statsOf(ledger, { at: AT, contracts: [contract] }));
    expect(lines).toContain(
      "    question thanks: the model answered yes in all 10 runs read, so it tells no work apart; reword it or drop it",
    );
    expect(lines).toContain(`      runs ${runIds.join(", ")}`);
  });

  it("stays quiet at 9 runs, and a caller can lower the threshold", async () => {
    const ledger = await judgedLedger(thanksAlways(9));
    const quiet = await readingsOf(ledger, { at: AT, contracts: [contract] });
    expect(quiet.populations[0]?.found).toEqual([]);
    const tuned = await readingsOf(ledger, {
      at: AT,
      contracts: [contract],
      thresholds: { unvaryingQuestion: { minRuns: 9 } },
    });
    expect(tuned.populations[0]?.found.map((reading) => reading.kind)).toEqual([
      "unvarying_question",
    ]);
  });

  it("stays quiet when one answer of 10 differs", async () => {
    const answers = thanksAlways(10).map((answer, i) =>
      i === 6 ? { ...answer, thanks: false } : answer,
    );
    const report = await readingsOf(await judgedLedger(answers), { at: AT, contracts: [contract] });
    expect(report.populations[0]?.found).toEqual([]);
  });

  it("reads choice and scale questions too, a scale's answers compared exactly", async () => {
    const choices = await readingsOf(
      await judgedLedger(Array.from({ length: 10 }, (_, i) => ({ thanks: i > 0, tone: "warm" }))),
      { at: AT, contracts: [contract] },
    );
    expect(
      choices.populations[0]?.found.map((r) => r.kind === "unvarying_question" && r.answer),
    ).toEqual(["warm"]);

    const level = await readingsOf(
      await judgedLedger(
        Array.from({ length: 10 }, (_, i) => ({ warmth: 4, thanks: i > 0 })),
        scaledRef,
      ),
      { at: AT, contracts: [scaled] },
    );
    expect(level.populations[0]?.found).toMatchObject([
      { kind: "unvarying_question", question: "warmth", answer: 4, runs: 10 },
    ]);
    // Within the tolerance isn't the same answer: a question can vary inside one level.
    const near = await readingsOf(
      await judgedLedger(
        Array.from({ length: 10 }, (_, i) => ({ warmth: i === 0 ? 3 : 4, thanks: i > 0 })),
        scaledRef,
      ),
      { at: AT, contracts: [scaled] },
    );
    expect(near.populations[0]?.found).toEqual([]);
  });

  it("counts a run once, by its latest successful judgment", async () => {
    // Ten runs whose last answer is yes, though one first answered no: the latest counts.
    const settled = await judgedLedger([{ thanks: false, tone: "cold" }, ...thanksAlways(9)]);
    await judgeAgain(settled, runId(0), { thanks: true, tone: "warm" });
    const read = await readingsOf(settled, { at: AT, contracts: [contract] });
    expect(read.populations[0]?.found).toMatchObject([
      { kind: "unvarying_question", question: "thanks", runs: 10 },
    ]);

    // The reverse: first yes, latest no, so the run's answer differs from the rest.
    const changed = await judgedLedger(thanksAlways(10));
    await judgeAgain(changed, runId(0), { thanks: false, tone: "warm" });
    const quiet = await readingsOf(changed, { at: AT, contracts: [contract] });
    expect(quiet.populations[0]?.found).toEqual([]);
  });

  it("reads runs with no judged event from the answers kept elsewhere, as agreement does", async () => {
    // Recorded before the contract had a judgment: no judged event, answers in a cache.
    const ledger = new MemoryLedger();
    const kept = new Map<string, Readonly<Record<string, unknown>>>();
    for (let i = 0; i < 10; i++) {
      await record(ledger, {
        runId: runId(i),
        note: `note ${i}`,
        review: { by: person("Ada"), answers: { thanks: true } },
      });
      kept.set(keyOf(`note ${i}`), { thanks: true, tone: i % 2 === 0 ? "warm" : "cold" });
    }
    const without = await readingsOf(ledger, { at: AT, contracts: [contract] });
    expect(without.populations[0]?.found).toEqual([]);
    const answers = (key: string) => kept.get(key);
    const report = await readingsOf(ledger, { at: AT, contracts: [contract], answers });
    expect(report.populations[0]?.found).toMatchObject([
      { kind: "unvarying_question", question: "thanks", answer: true, runs: 10 },
    ]);
    // Agreement found the same answers for the same runs.
    const stats = await statsOf(ledger, { at: AT, contracts: [contract], answers });
    expect(stats.populations[0]?.answerAgreement[0]?.questions[0]?.agreed).toEqual({
      count: 10,
      of: 10,
    });
  });

  it("says it can't be read when runs were judged but the contract isn't given", async () => {
    const report = await readingsOf(await judgedLedger(thanksAlways(10)), { at: AT });
    expect(report.populations[0]?.found).toEqual([]);
    expect(report.populations[0]?.unread.map((unread) => unread.kind)).toContain(
      "unvarying_question",
    );
  });
});
