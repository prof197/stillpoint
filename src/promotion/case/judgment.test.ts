import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  hashJson,
  judgmentRequest,
  lookup,
  STILLPOINT_VERSION,
  scale,
} from "../../contract/index.ts";
import {
  type LedgerEvent,
  MemoryLedger,
  populationKey,
  type Reason,
  type Reviewer,
  recordFinding,
} from "../../ledger/index.ts";
import { agentViewHash } from "../../schema/index.ts";
import { type BlindLabels, blindLabelsSchema } from "../../stats/index.ts";
import { validate } from "../../validate/index.ts";
import { buildCase, formatCase } from "./build.ts";
import type { CaseOptions } from "./types.ts";

const ORDER = { customer: "Customer 1", total: 3000 };
const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: async () => ORDER,
});

const definition = {
  name: "thank_note",
  source: import.meta.url,
  description: "A thank-you note for one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: { total: derived(z.number().int()), note: derived(z.string()) },
  checks: [
    {
      id: "total_positive",
      severity: "blocker" as const,
      covers: ["total"] as const,
      run: (values: { total: number }) =>
        values.total > 0 ? [] : [{ path: "total", message: "Not positive." }],
    },
  ],
};

const v1 = defineContract({ ...definition, version: 1 });

/** The next version adds only a judgment, which the agent never sees. */
const v2 = defineContract({
  ...definition,
  version: 2,
  judgment: {
    model: { provider: "anthropic", id: "model-a" },
    questions: {
      thanks: { ask: "Does it thank the customer?", covers: ["note"], answer: z.boolean() },
      tone: {
        ask: "What is its tone?",
        covers: ["note"],
        answer: z.enum(["formal", "warm", "cold"]),
        revise: true,
      },
      named: { ask: "Is the customer named?", covers: ["note"], answer: z.boolean() },
    },
    judge: (answers: { thanks: boolean; tone: string; named: boolean }) => [
      ...(answers.thanks
        ? []
        : [
            {
              severity: "flag" as const,
              questions: ["thanks" as const],
              path: "note",
              message: "No thanks.",
            },
          ]),
      ...(answers.tone === "cold"
        ? [
            {
              severity: "flag" as const,
              questions: ["tone" as const],
              path: "note",
              message: "Cold.",
            },
          ]
        : []),
      ...(answers.named
        ? []
        : [
            {
              severity: "info" as const,
              questions: ["named" as const],
              path: "note",
              message: "Unnamed.",
            },
          ]),
    ],
  },
});

const GOOD = { thanks: true, tone: "warm", named: true } as const;
const P1 = "thank_note@1";
const P2 = "thank_note@2";
const READ_AT = "2026-03-02T09:00:00.000Z";
const INPUT = { orderId: "order-001" };
const SOURCES = [
  { id: "get_order-1", kind: "lookup" as const, lookup: "get_order", args: INPUT, content: ORDER },
];
const ADA: Reviewer = { kind: "person", name: "Ada" };

const at = (minute: number, second = 0) =>
  new Date(Date.UTC(2026, 2, 1, 9, minute, second)).toISOString();

const draftOf = (note: string) => ({
  values: { total: 3000, note },
  citations: {
    total: [{ source: "get_order-1", at: "total" }],
    note: [{ source: "get_order-1" }],
  },
});

/** The key v2's judgment puts about a note. */
const keyOf = (note: string) => judgmentRequest(v2, draftOf(note), { sources: SOURCES }).key;

interface Spec {
  readonly runId: string;
  readonly contract: AnyContract;
  readonly minute: number;
  readonly note: string;
  /** The model's answers at the submit, or the error its call failed with. */
  readonly model?: Readonly<Record<string, unknown>> | { readonly error: string };
  /** Revise against a cold tone first, at an earlier submit the run sent back. */
  readonly revisedFirst?: boolean;
  readonly review?: {
    readonly action: "approve" | "correct";
    readonly answers?: Record<string, unknown>;
  };
}

/**
 * Appends one run as the loop would record it: start, lookup, the agent's offer (with a
 * revision first, when asked), the judgment's answers, the submit routed by its findings at
 * assist, and an approval or correction by a person.
 */
async function record(ledger: MemoryLedger, spec: Spec): Promise<void> {
  let second = 0;
  const when = () => at(spec.minute, second++);
  const agent = { kind: "agent" } as const;
  const append = (event: LedgerEvent) => ledger.append(event);
  const contractRef = { name: spec.contract.name, version: spec.contract.version };
  await append({
    type: "run_started",
    runId: spec.runId,
    at: when(),
    by: agent,
    contract: contractRef,
    stillpoint: STILLPOINT_VERSION,
    input: INPUT,
    population: populationKey({ contract: contractRef }),
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
    agentView: agentViewHash(spec.contract),
  });
  await append({
    type: "lookup_called",
    runId: spec.runId,
    at: when(),
    by: agent,
    lookup: "get_order",
    args: INPUT,
    result: { ok: true, sourceId: "get_order-1", content: ORDER, contentHash: hashJson(ORDER) },
  });

  /** One offer, judged as a submit would judge it; returns its submit's findings and reasons. */
  const offerAndJudge = async (note: string, model: Spec["model"]) => {
    const draft = draftOf(note);
    const answers = model !== undefined && !("error" in model) ? model : undefined;
    const run = { input: INPUT, startedAt: at(spec.minute), sources: SOURCES };
    const checked = validate(spec.contract, draft, run);
    const offer = await append({
      type: "offer_made",
      runId: spec.runId,
      at: when(),
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: {
        outcome: checked.outcome,
        findings: checked.findings.map(recordFinding),
        missing: [...checked.missing],
      },
    });
    if (spec.contract.judgment === undefined || model === undefined) {
      return { offerSeq: offer.seq, reasons: [] as Reason[], judgment: undefined };
    }
    const judged = await append({
      type: "judged",
      runId: spec.runId,
      at: when(),
      by: { kind: "automated", name: "anthropic/model-a" },
      offerSeq: offer.seq,
      model: { provider: "anthropic", id: "model-a" },
      key: judgmentRequest(spec.contract, draft, run).key,
      result:
        answers === undefined
          ? { ok: false, error: String((model as { error: string }).error) }
          : { ok: true, answers: answers as Record<string, never>, cached: false },
      costUsd: 0.01,
    });
    if (answers === undefined) {
      return {
        offerSeq: offer.seq,
        reasons: [{ kind: "judgment_failed", error: "The call failed." }] as Reason[],
        judgment: { judgedSeq: judged.seq, findings: [] },
      };
    }
    const findings = validate(spec.contract, draft, { ...run, answers })
      .findings.filter((finding) => finding.checkKind === "judgment")
      .map(recordFinding);
    const reasons = findings
      .filter((finding) => finding.severity === "flag")
      .map((finding): Reason => ({ kind: finding.revise ? "revise" : "flag", finding }));
    return { offerSeq: offer.seq, reasons, judgment: { judgedSeq: judged.seq, findings } };
  };

  const revisedAgainst: Reason[] = [];
  if (spec.revisedFirst) {
    const first = await offerAndJudge("Noted.", { ...GOOD, tone: "cold" });
    await append({
      type: "submitted",
      runId: spec.runId,
      at: when(),
      by: agent,
      mode: "complete",
      offerSeq: first.offerSeq,
      result: "blocked",
      reasons: first.reasons,
      ...(first.judgment === undefined ? {} : { judgment: first.judgment }),
    });
    const findings = first.reasons.flatMap((reason) =>
      reason.kind === "revise" ? [reason.finding] : [],
    );
    revisedAgainst.push({ kind: "revised", findings });
  }
  const last = await offerAndJudge(spec.note, spec.model);
  await append({
    type: "submitted",
    runId: spec.runId,
    at: when(),
    by: agent,
    mode: "complete",
    offerSeq: last.offerSeq,
    result: "review",
    reasons: [...last.reasons, ...revisedAgainst, { kind: "assist" }],
    ...(last.judgment === undefined ? {} : { judgment: last.judgment }),
  });

  const review = spec.review;
  if (review === undefined) return;
  const answers = review.answers === undefined ? {} : { answers: review.answers as never };
  let offerSeq = last.offerSeq;
  let values: Record<string, string | number> = draftOf(spec.note).values;
  const changes: { field: string; before: string; after: string }[] = [];
  if (review.action === "correct") {
    values = { ...values, note: `${spec.note} Thank you.` };
    changes.push({ field: "note", before: spec.note, after: String(values.note) });
    const correction = await append({
      type: "offer_made",
      runId: spec.runId,
      at: when(),
      by: ADA,
      sent: { values: { note: values.note as string }, citations: {} },
      supplied: [],
      draft: { values, citations: draftOf(spec.note).citations },
      validation: { outcome: "valid", findings: [], missing: [] },
    });
    offerSeq = correction.seq;
  }
  const reviewed = await append({
    type: "reviewed",
    runId: spec.runId,
    at: when(),
    by: ADA,
    action: review.action,
    offerSeq,
    verdicts: [],
    changes,
    ...answers,
  });
  await append({
    type: "settled",
    runId: spec.runId,
    at: when(),
    by: ADA,
    offerSeq,
    values,
    via: { type: "reviewed", seq: reviewed.seq },
  });
}

const options = (more: Partial<CaseOptions> = {}): CaseOptions => ({
  contracts: [v1, v2],
  at: READ_AT,
  ...more,
});

const labelFile = (labels: BlindLabels["labels"]): BlindLabels =>
  blindLabelsSchema.parse({
    labeledBy: "Riley Example",
    at: "2026-02-20T10:00:00Z",
    contract: { name: "thank_note", version: 2 },
    labels,
  });

describe("buildCase: a contract with a judgment", () => {
  it("lists judged fields apart from code-checked and unchecked ones", async () => {
    const shown = await buildCase(new MemoryLedger(), P2, options());
    expect(shown.coverage).toEqual({
      checked: [{ field: "total", checks: [{ id: "total_positive", severity: "blocker" }] }],
      unchecked: [],
      judged: [{ field: "note", questions: ["thanks", "tone", "named"] }],
    });
    const lines = formatCase(shown);
    expect(lines).toContain("  judged by the model, not by a check: note (thanks, tone, named)");
    expect(lines).toContain("  checked by nothing: none");
    expect(lines).toContain("Judgment by anthropic/model-a");
    expect(lines).toContain("  tone: What is its tone? (formal / warm / cold; reads note)");
    expect(lines).toContain("  thanks: Does it thank the customer? (yes / no; reads note)");
  });

  it("keeps a contract without a judgment's case as it was", async () => {
    const shown = await buildCase(new MemoryLedger(), P1, options());
    expect(Object.hasOwn(shown, "judgment")).toBe(false);
    expect(Object.hasOwn(shown.coverage, "judged")).toBe(false);
    expect(Object.hasOwn(shown.carryover, "unanswered")).toBe(false);
    expect(shown.coverage.unchecked).toEqual(["note"]);
  });

  it("counts judgment flags, a failed judgment and a revision as findings, info alone as clean", async () => {
    const ledger = new MemoryLedger();
    const approve = { action: "approve" } as const;
    await record(ledger, {
      runId: "run-001",
      contract: v2,
      minute: 1,
      note: "Thanks!",
      model: GOOD,
      review: approve,
    });
    // Info never routes, so a run whose only judgment finding is info is clean.
    await record(ledger, {
      runId: "run-002",
      contract: v2,
      minute: 2,
      note: "Thanks, friend!",
      model: { ...GOOD, named: false },
      review: approve,
    });
    await record(ledger, {
      runId: "run-003",
      contract: v2,
      minute: 3,
      note: "Received.",
      model: { ...GOOD, thanks: false },
      review: approve,
    });
    await record(ledger, {
      runId: "run-004",
      contract: v2,
      minute: 4,
      note: "Thanks again!",
      model: { error: "The provider timed out." },
      review: approve,
    });
    await record(ledger, {
      runId: "run-005",
      contract: v2,
      minute: 5,
      note: "Many thanks!",
      model: GOOD,
      revisedFirst: true,
      review: approve,
    });

    const shown = await buildCase(ledger, P2, options());
    const people = shown.agreement.find((row) => row.reviewer === "person");
    expect(people?.clean).toBe(2);
    expect(people?.agreed).toBe(2);
  });

  it("shows each question's agreement, reviews and blind labels on rows of their own", async () => {
    const ledger = new MemoryLedger();
    const notes = ["Thanks!", "Thanks, friend!", "Thank you!", "Cheers!"];
    for (const [i, note] of notes.entries()) {
      await record(ledger, {
        runId: `run-00${i + 1}`,
        contract: v2,
        minute: i + 1,
        note,
        model: GOOD,
        // People call the tone formal in three of four reviews.
        review: { action: "approve", answers: { ...GOOD, tone: i === 0 ? "warm" : "formal" } },
      });
    }
    const labels = labelFile([
      { key: keyOf("Thanks!"), answers: { thanks: true, tone: "warm" } },
      { key: keyOf("Thank you!"), answers: { thanks: false, tone: "warm" } },
      { key: keyOf("Never judged."), answers: { thanks: true } },
    ]);
    const shown = await buildCase(ledger, P2, options({ blindLabels: [labels] }));
    expect(shown.judgment?.agreement).toEqual([
      {
        from: "person",
        questions: [
          { question: "thanks", agreed: { count: 4, of: 4 }, overruled: [] },
          {
            question: "tone",
            agreed: { count: 1, of: 4 },
            overruled: ["run-002", "run-003", "run-004"].map((runId) => ({
              kind: "review",
              runId,
              reviewSeq: 6,
            })),
          },
          { question: "named", agreed: { count: 4, of: 4 }, overruled: [] },
        ],
        unmatched: [],
      },
      {
        from: "blind_labels",
        labeledBy: "Riley Example",
        labeledAt: "2026-02-20T10:00:00Z",
        questions: [
          {
            question: "thanks",
            agreed: { count: 1, of: 2 },
            overruled: [{ kind: "label", key: keyOf("Thank you!") }],
          },
          { question: "tone", agreed: { count: 2, of: 2 }, overruled: [] },
          { question: "named", agreed: { count: 0, of: 0 }, overruled: [] },
        ],
        unmatched: [{ kind: "label", key: keyOf("Never judged.") }],
      },
    ]);
    expect(shown.judgment?.overruled).toEqual([
      { question: "tone", from: "reviews", overruled: { count: 3, of: 4 } },
    ]);
    const lines = formatCase(shown);
    expect(lines).toContain("  Agreement with the model, answers in a person's reviews");
    expect(lines).toContain(
      "  Agreement with the model, blind labels by Riley Example at 2026-02-20T10:00:00Z",
    );
    expect(lines).toContain(
      "  tone: overruled by people's reviews in 3 of 4 (75%) answers; reword it or drop it",
    );
  });

  it("shows a scale question's agreement exactly and within its tolerance", async () => {
    const warm = defineContract({
      ...definition,
      name: "warm_note",
      version: 1,
      judgment: {
        model: { provider: "anthropic", id: "model-a" },
        questions: {
          warmth: {
            ask: "How warm is the note?",
            criteria: "Warmth is how personally the note speaks to the customer.",
            covers: ["note"],
            answer: scale({
              from: 1,
              to: 5,
              levels: { 1: "Cold", 2: "Cool", 3: "Plain", 4: "Warm", 5: "Glowing" },
              tolerance: 1,
            }),
          },
        },
        judge: () => [],
      },
    });
    const ledger = new MemoryLedger();
    // Against the model's 4: one exact, one a level off, three beyond the tolerance.
    for (const [i, warmth] of [4, 3, 2, 1, 1].entries()) {
      await record(ledger, {
        runId: `run-00${i + 1}`,
        contract: warm,
        minute: i + 1,
        note: `Thanks, ${i}!`,
        model: { warmth: 4 },
        review: { action: "approve", answers: { warmth } },
      });
    }
    const shown = await buildCase(ledger, "warm_note@1", { contracts: [warm], at: READ_AT });
    expect(shown.judgment?.agreement[0]?.questions).toEqual([
      {
        question: "warmth",
        agreed: { count: 1, of: 5 },
        withinTolerance: { tolerance: 1, agreed: { count: 2, of: 5 } },
        overruled: ["run-003", "run-004", "run-005"].map((runId) => ({
          kind: "review",
          runId,
          reviewSeq: 6,
        })),
      },
    ]);
    expect(shown.judgment?.overruled).toEqual([
      { question: "warmth", from: "reviews", overruled: { count: 3, of: 5 }, tolerance: 1 },
    ]);
    const lines = formatCase(shown);
    expect(lines).toContain("  warmth: How warm is the note? (1 to 5, within 1; reads note)");
    expect(lines).toContain("    warmth  agreed 1 of 5 (20%) exactly, 2 of 5 (40%) within 1");
    expect(lines).toContain(
      "  warmth: overruled by people's reviews by more than 1 in 3 of 5 (60%) answers; reword it or drop it",
    );
  });

  it("names a question whose answers never vary, earlier runs' cached answers included", async () => {
    const ledger = new MemoryLedger();
    const kept = new Map<string, Readonly<Record<string, unknown>>>();
    // Five runs under version 1, before it had a judgment, and five judged live under 2.
    for (let i = 0; i < 10; i++) {
      const note = `Thanks, ${i}!`;
      const answers = { ...GOOD, tone: i % 2 === 0 ? "warm" : "formal" } as const;
      if (i < 5) kept.set(keyOf(note), answers);
      await record(ledger, {
        runId: `run-${String(i + 1).padStart(3, "0")}`,
        contract: i < 5 ? v1 : v2,
        minute: i + 1,
        note,
        ...(i < 5 ? {} : { model: answers }),
        review: { action: "approve" },
      });
    }
    const shown = await buildCase(ledger, P2, options({ answers: (key) => kept.get(key) }));
    expect(shown.carryover.replayed).toBe(5);
    expect(shown.judgment?.unvarying).toEqual([
      { question: "thanks", answer: true, runs: 10 },
      { question: "named", answer: true, runs: 10 },
    ]);
    const lines = formatCase(shown);
    expect(lines).toContain(
      "  thanks: answered yes in all 10 runs, so it tells no work apart; reword it or drop it",
    );

    // Without the cache only the five live runs have answers, too few to read.
    const live = await buildCase(ledger, P2, options());
    expect(live.judgment?.unvarying).toEqual([]);
    expect(formatCase(live)).toContain("  never varies: none");
  });

  it("judges earlier runs again with recorded answers, and doesn't count those without", async () => {
    const ledger = new MemoryLedger();
    const approve = { action: "approve" } as const;
    // Version 1 had no judgment; the agent saw the same contract, so its runs carry over.
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      note: "Thanks!",
      review: approve,
    });
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      note: "Received.",
      review: approve,
    });
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 3,
      note: "Unanswered.",
      review: approve,
    });
    // A live run under version 2 judged the same work as run-001, so its answers stand in.
    await record(ledger, {
      runId: "run-004",
      contract: v2,
      minute: 4,
      note: "Thanks!",
      model: GOOD,
      review: approve,
    });
    const cache = new Map([[keyOf("Received."), { ...GOOD, thanks: false }]]);

    const shown = await buildCase(ledger, P2, options({ answers: (key) => cache.get(key) }));
    expect(shown.carryover.replayed).toBe(2);
    expect(shown.carryover.unanswered).toBe(1);
    expect(shown.carryover.line).toBe(
      "1 live and 1 replayed clean runs. Replayed runs ran under version 1 and were judged again under version 2; they count because the agent saw the same contract: only checks or code changed. 1 earlier reviewed run isn't counted: no answers to version 2's judgment were recorded for it, in the ledger or in the answers given, and a run judged on its checks alone says nothing about the contract's whole rules.",
    );
    // The run whose answers bring a flag moved: clean then, findings now.
    expect(shown.moved).toEqual([
      {
        runId: "run-002",
        startedAt: at(2),
        version: 1,
        was: "clean",
        now: "findings",
        findings: [{ checkId: "judgment", severity: "flag", path: ["note"] }],
        missing: [],
      },
    ]);
    const people = shown.agreement.find((row) => row.reviewer === "person");
    expect([people?.clean, people?.live, people?.replayed]).toEqual([2, 1, 1]);
  });

  it("says how many runs of a version shown beside had no answers to judge them by", async () => {
    // Version 1 told the agent something else, so its runs go beside rather than carry over.
    const v1Told = defineContract({
      ...definition,
      version: 1,
      description: "A short note for one order.",
    });
    const ledger = new MemoryLedger();
    const approve = { action: "approve" } as const;
    await record(ledger, {
      runId: "run-001",
      contract: v1Told,
      minute: 1,
      note: "Thanks!",
      review: approve,
    });
    await record(ledger, {
      runId: "run-002",
      contract: v1Told,
      minute: 2,
      note: "Received.",
      review: approve,
    });
    const cache = new Map([[keyOf("Received."), { ...GOOD, thanks: false }]]);

    const shown = await buildCase(
      ledger,
      P2,
      options({ contracts: [v1Told, v2], answers: (key) => cache.get(key) }),
    );
    expect(shown.carryover.unanswered).toBe(0);
    expect(shown.beside.map((other) => [other.why, other.moved])).toEqual([
      ["previous_version", 1],
    ]);
    expect(shown.carryover.line).toBe(
      "0 clean runs, all live. Version 1's runs don't count: the agent saw a different contract (its fields, descriptions or lookups changed), so they're shown beside, never pooled; replay moved 1 of its 2 reviewed runs. Of version 1's runs, 1 had no answers to version 2's judgment, so replay couldn't say whether it moved.",
    );
  });
});
