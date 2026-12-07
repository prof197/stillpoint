import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineContract,
  derived,
  extracted,
  hashJson,
  type JudgmentReply,
  type JudgmentRequest,
  judgmentRequest,
  lookup,
} from "../contract/index.ts";
import { MemoryLedger, type StoredEvent, type StoredEventOf } from "../ledger/index.ts";
import { type OfferInput, RunError, type RunErrorCode } from "./api.ts";
import { createLoop } from "./loop.ts";

const ORDER = { customer: "Customer 1", total: 3000 };

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: () => ORDER,
});

const questions = {
  warm: {
    ask: "Does the letter read warm?",
    covers: ["letter"],
    answer: z.boolean(),
    revise: true,
  },
  tone: {
    ask: "Which tone does it take?",
    covers: ["letter"],
    answer: z.enum(["formal", "casual", "curt"]),
  },
  sincere: { ask: "Does it read sincere?", covers: ["letter"], answer: z.boolean() },
} as const;

type Answers = { warm: boolean; tone: "formal" | "casual" | "curt"; sincere: boolean };

const flag = (question: keyof Answers, message: string) => ({
  severity: "flag" as const,
  questions: [question],
  path: "letter",
  message,
});

const letters = defineContract({
  name: "toy_letter",
  version: 1,
  source: import.meta.url,
  description: "A short thank-you letter for one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: { customer: extracted(z.string()), letter: derived(z.string()) },
  checks: [
    {
      id: "letter_names_customer",
      severity: "flag",
      revise: true,
      covers: ["letter", "customer"],
      run: (v) =>
        v.letter.includes(v.customer) ? [] : [{ path: "letter", message: "Name the customer" }],
    },
    {
      id: "letter_not_shouted",
      severity: "blocker",
      covers: ["letter"],
      run: (v) =>
        v.letter === v.letter.toUpperCase() ? [{ path: "letter", message: "All capitals" }] : [],
    },
  ],
  judgment: {
    model: { provider: "synthetic", id: "judge-1" },
    questions,
    judge: (answers: Answers) => [
      ...(answers.warm ? [] : [flag("warm", "Reads cold")]),
      ...(answers.tone === "curt" ? [flag("tone", "Curt")] : []),
      ...(answers.tone === "casual"
        ? [
            {
              severity: "info" as const,
              questions: ["tone" as const],
              path: "letter",
              message: "Casual",
            },
          ]
        : []),
      ...(answers.sincere ? [] : [flag("sincere", "Reads insincere")]),
    ],
  },
});

const plain = defineContract({
  name: "toy_plain",
  version: 1,
  source: import.meta.url,
  description: "The customer of one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: { customer: extracted(z.string()) },
  checks: [],
});

const GOOD: Answers = { warm: true, tone: "formal", sincere: true };
const ok = (answers: Partial<Answers> = {}, costUsd = 0.01): JudgmentReply => ({
  ok: true,
  answers: { ...GOOD, ...answers },
  cached: false,
  costUsd,
});

/** A judgment source that plays back its replies in order, the last one from then on. */
function answering(...replies: (JudgmentReply | Error | unknown)[]) {
  const calls: JudgmentRequest[] = [];
  const source = async (request: JudgmentRequest): Promise<JudgmentReply> => {
    calls.push(request);
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    if (reply instanceof Error) throw reply;
    return reply as JudgmentReply;
  };
  return { source, calls };
}

const cite = (at: string) => [{ source: "get_order-1", at }];
const letterOffer = (letter: string): OfferInput => ({
  values: { customer: ORDER.customer, letter },
  citations: { customer: cite("customer"), letter: cite("customer") },
});
const NAMED = "Thank you for your order, Customer 1.";

async function setup(
  source: (request: JudgmentRequest) => Promise<JudgmentReply>,
  { auto = false, limit }: { auto?: boolean; limit?: number } = {},
) {
  const ledger = new MemoryLedger();
  if (auto) {
    const content = { runs: 30 };
    await ledger.decide({
      type: "decided",
      population: "toy_letter@1",
      at: "2026-02-01T08:00:00Z",
      by: { kind: "person", name: "reviewer-one" },
      action: "promote",
      from: "assist",
      to: "auto",
      reason: "The synthetic case says so.",
      case: { hash: hashJson(content), content },
    });
  }
  let runs = 0;
  let ticks = 0;
  const loop = createLoop({
    ledger,
    contracts: [letters, plain],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    judgment: source,
    ...(limit === undefined ? {} : { blockedSubmitLimit: { toy_letter: limit } }),
  });
  await loop.startRun("toy_letter", { orderId: "order-001" });
  await loop.lookup("run-001", "get_order", { orderId: "order-001" });
  return { ledger, loop };
}

const of = <T extends StoredEvent["type"]>(events: readonly StoredEvent[], type: T) =>
  events.filter((e): e is StoredEventOf<T> => e.type === type);

async function rejection(promise: Promise<unknown>): Promise<RunErrorCode> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RunError)) throw new Error(`Expected a RunError, got ${String(error)}`);
  return error.code;
}

describe("judging at submit", () => {
  it("records the model's answers before the judge reads them, then the submit's findings", async () => {
    const { source, calls } = answering(ok({ tone: "casual", sincere: false }, 0.02));
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    const result = await loop.submit("run-001", "complete");

    const events = await ledger.events("run-001");
    const [offer] = of(events, "offer_made");
    if (offer === undefined) throw new Error("no offer");
    const request = judgmentRequest(letters, offer.draft, {
      sources: [
        { id: "get_order-1", kind: "lookup", lookup: "get_order", args: {}, content: ORDER },
      ],
    });
    expect(calls).toEqual([request]);
    expect(events.slice(-2)).toEqual([
      {
        seq: 4,
        type: "judged",
        runId: "run-001",
        at: expect.any(String),
        by: { kind: "automated", name: "synthetic/judge-1" },
        offerSeq: 3,
        model: { provider: "synthetic", id: "judge-1" },
        key: request.key,
        result: { ok: true, answers: { ...GOOD, tone: "casual", sincere: false }, cached: false },
        costUsd: 0.02,
      },
      expect.objectContaining({
        seq: 5,
        type: "submitted",
        result: "review",
        judgment: {
          judgedSeq: 4,
          findings: [
            {
              checkId: "judgment",
              checkKind: "judgment",
              severity: "info",
              path: ["letter"],
              message: "Casual",
              questions: ["tone"],
            },
            {
              checkId: "judgment",
              checkKind: "judgment",
              severity: "flag",
              path: ["letter"],
              message: "Reads insincere",
              questions: ["sincere"],
            },
          ],
        },
      }),
    ]);
    // The flag routes the run; the info is recorded and shown, never a reason.
    expect(result.reasons.map((r) => r.kind)).toEqual(["flag", "assist"]);
    // The offer's own validation never holds judgment findings.
    expect(offer.validation.findings.filter((f) => f.checkKind === "judgment")).toEqual([]);
  });

  it("settles a clean judged run at auto when the judgment finds only info", async () => {
    const { source } = answering(ok({ tone: "casual" }));
    const { loop } = await setup(source, { auto: true });
    await loop.offer("run-001", letterOffer(NAMED));
    expect(await loop.submit("run-001", "complete")).toMatchObject({
      result: "settled",
      reasons: [],
    });
  });

  it("never judges over a blocker or a gap, and never calls the model for them", async () => {
    const { source, calls } = answering(ok());
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", { values: { customer: ORDER.customer }, citations: {} });
    await loop.submit("run-001", "complete");
    await loop.offer("run-001", letterOffer("THANK YOU, CUSTOMER 1"));
    await loop.submit("run-001", "complete");
    expect(calls).toEqual([]);
    const events = await ledger.events("run-001");
    expect(of(events, "judged")).toEqual([]);
    expect(of(events, "submitted").map((s) => s.judgment)).toEqual([undefined, undefined]);
  });

  it("judges a complete draft submitted as is, so the person sees its findings", async () => {
    const { source, calls } = answering(ok({ tone: "curt" }));
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    const result = await loop.submit("run-001", "as_is");
    expect(calls).toHaveLength(1);
    expect(result.reasons.map((r) => r.kind)).toEqual(["flag", "as_is", "assist"]);
    const [submitted] = of(await ledger.events("run-001"), "submitted");
    expect(submitted?.judgment?.findings.map((f) => f.message)).toEqual(["Curt"]);
  });

  it("doesn't judge an incomplete draft submitted as is", async () => {
    const { source, calls } = answering(ok());
    const { loop } = await setup(source);
    await loop.offer("run-001", { values: { customer: ORDER.customer }, citations: {} });
    await loop.submit("run-001", "as_is");
    expect(calls).toEqual([]);
  });

  it("reads the answers a run already recorded for the same request, and appends nothing", async () => {
    const { source, calls } = answering(ok({ warm: false }));
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    expect((await loop.submit("run-001", "complete")).result).toBe("blocked");
    // The agent submits again without revising: the same request, so the same answers.
    expect((await loop.submit("run-001", "complete")).result).toBe("blocked");
    expect(calls).toHaveLength(1);
    const events = await ledger.events("run-001");
    expect(of(events, "judged")).toHaveLength(1);
    expect(of(events, "submitted").map((s) => s.judgment?.judgedSeq)).toEqual([4, 4]);
  });

  it("judges against the sources the offer was validated with, not lookups made since", async () => {
    const { source, calls } = answering(ok());
    const { loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    await loop.lookup("run-001", "get_order", { orderId: "order-001" });
    await loop.submit("run-001", "complete");
    const [request] = calls;
    expect(request?.sources).toEqual([{ kind: "lookup", lookup: "get_order", content: ORDER }]);
  });
});

describe("a judgment that can't answer", () => {
  it("records the error and its cost, and sends the run to a person even at auto", async () => {
    const { source } = answering({ ok: false, error: "Rate limited", costUsd: 0.001 });
    const { ledger, loop } = await setup(source, { auto: true });
    await loop.offer("run-001", letterOffer(NAMED));
    const result = await loop.submit("run-001", "complete");
    expect(result).toMatchObject({
      result: "review",
      reasons: [{ kind: "judgment_failed", error: "Rate limited" }],
    });
    const events = await ledger.events("run-001");
    expect(of(events, "judged")).toEqual([
      expect.objectContaining({ result: { ok: false, error: "Rate limited" }, costUsd: 0.001 }),
    ]);
    expect(of(events, "submitted")[0]?.judgment).toBeUndefined();
  });

  it("takes a source that throws as a failure that cost nothing", async () => {
    const { source } = answering(new Error("Connection reset"));
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    const result = await loop.submit("run-001", "complete");
    expect(result.reasons).toContainEqual(
      expect.objectContaining({ kind: "judgment_failed", error: "Connection reset" }),
    );
    expect(of(await ledger.events("run-001"), "judged")[0]).toMatchObject({
      result: { ok: false, error: "Connection reset" },
      costUsd: 0,
    });
  });

  it("takes a reply that isn't one as a failure, keeping a cost it can read", async () => {
    const { source } = answering({ ok: true, answers: { warm: () => true }, costUsd: 0.5 });
    const { ledger, loop } = await setup(source);
    await loop.offer("run-001", letterOffer(NAMED));
    await loop.submit("run-001", "complete");
    const [judged] = of(await ledger.events("run-001"), "judged");
    expect(judged?.result).toMatchObject({
      ok: false,
      error: expect.stringMatching(/didn't parse/),
    });
    expect(judged?.costUsd).toBe(0.5);
  });

  it("is asked again at the next submit rather than reused", async () => {
    const { source, calls } = answering({ ok: false, error: "", costUsd: 0 }, ok());
    const { ledger, loop } = await setup(source);
    // A revisable flag sends the work back whatever the judgment did.
    await loop.offer("run-001", letterOffer("Thank you for your order."));
    const first = await loop.submit("run-001", "complete");
    expect(first.reasons.map((r) => r.kind)).toEqual(["revise"]);
    await loop.submit("run-001", "complete");
    expect(calls).toHaveLength(2);
    expect(of(await ledger.events("run-001"), "judged").map((j) => j.result.ok)).toEqual([
      false,
      true,
    ]);
    expect(of(await ledger.events("run-001"), "judged")[0]?.result).toEqual({
      ok: false,
      error: "The judgment source failed without saying why",
    });
  });
});

describe("revising against a flag", () => {
  it("goes back to the agent on a revisable judgment flag, then to a person at auto", async () => {
    const { source } = answering(ok({ warm: false }), ok());
    const { ledger, loop } = await setup(source, { auto: true });
    await loop.offer("run-001", letterOffer(NAMED));
    const first = await loop.submit("run-001", "complete");
    expect(first).toMatchObject({
      result: "blocked",
      blockedSubmits: 1,
      reasons: [
        {
          kind: "revise",
          finding: { checkId: "judgment", questions: ["warm"], revise: true },
          message: expect.stringMatching(/you may revise it/),
        },
      ],
    });
    await loop.offer("run-001", letterOffer(`${NAMED} We loved packing it.`));
    const second = await loop.submit("run-001", "complete");
    // Clean now, at auto, but it revised: a person sees what fired and what changed.
    expect(second).toMatchObject({
      result: "review",
      reasons: [
        {
          kind: "revised",
          findings: [{ checkId: "judgment", message: "Reads cold", revise: true }],
        },
      ],
    });
    expect((await loop.getRun("run-001")).status).toBe("review");
    expect(of(await ledger.events("run-001"), "settled")).toEqual([]);
  });

  it("goes back on a revisable contract flag, and judges the draft in the same submit", async () => {
    const { source, calls } = answering(ok({ warm: false }), ok());
    const { loop } = await setup(source);
    await loop.offer("run-001", letterOffer("Thank you for your order."));
    const first = await loop.submit("run-001", "complete");
    expect(calls).toHaveLength(1);
    expect(first.reasons.map((r) => [r.kind, "finding" in r ? r.finding.checkId : ""])).toEqual([
      ["revise", "letter_names_customer"],
      ["revise", "judgment"],
    ]);
    await loop.offer("run-001", letterOffer(NAMED));
    const second = await loop.submit("run-001", "complete");
    expect(second.reasons.map((r) => r.kind)).toEqual(["revised", "assist"]);
  });

  it("is suspended at the limit like a blocked run", async () => {
    const { source } = answering(ok({ warm: false }));
    const { loop } = await setup(source, { limit: 2 });
    await loop.offer("run-001", letterOffer(NAMED));
    await loop.submit("run-001", "complete");
    const second = await loop.submit("run-001", "complete");
    expect(second.result).toBe("review");
    expect(second.reasons.map((r) => r.kind)).toEqual(["revise", "revised", "exhausted"]);
  });
});

describe("reviewing a judged run", () => {
  async function inReview(answers: Partial<Answers>) {
    const { source, calls } = answering(ok(answers));
    const setUp = await setup(source);
    await setUp.loop.offer("run-001", letterOffer(NAMED));
    await setUp.loop.submit("run-001", "complete");
    return { ...setUp, calls };
  }

  it("never judges a correction", async () => {
    const { ledger, loop, calls } = await inReview({ tone: "curt" });
    const result = await loop.correct("run-001", {
      by: "Reviewer One",
      values: { letter: `${NAMED} With thanks.` },
      citations: { letter: cite("customer") },
    });
    expect(result.status).toBe("settled");
    expect(calls).toHaveLength(1);
    const events = await ledger.events("run-001");
    expect(of(events, "judged")).toHaveLength(1);
    const correction = of(events, "offer_made").at(-1);
    expect(correction?.by).toEqual({ kind: "person", name: "Reviewer One" });
    expect(correction?.validation.findings).toEqual([]);
  });

  it("records a reviewer's answers, parsed by their questions", async () => {
    const { ledger, loop } = await inReview({ tone: "curt" });
    await loop.approve("run-001", {
      by: "Reviewer One",
      offerSeq: 3,
      answers: { tone: "formal", sincere: true },
    });
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed?.answers).toEqual({ tone: "formal", sincere: true });
  });

  it("records a corrector's answers too", async () => {
    const { ledger, loop } = await inReview({ tone: "curt" });
    await loop.correct("run-001", {
      by: "Reviewer One",
      values: { letter: `${NAMED} With thanks.` },
      citations: { letter: cite("customer") },
      answers: { warm: true },
    });
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed?.answers).toEqual({ warm: true });
  });

  it("refuses answers to a question the judgment doesn't ask, or that it doesn't take", async () => {
    const { loop } = await inReview({ tone: "curt" });
    const approve = (answers: Record<string, unknown>) =>
      loop.approve("run-001", { by: "Reviewer One", offerSeq: 3, answers: answers as never });
    expect(await rejection(approve({ polite: true }))).toBe("invalid_review");
    expect(await rejection(approve({ tone: "loud" }))).toBe("invalid_review");
    expect(await rejection(approve({ warm: "yes" }))).toBe("invalid_review");
    const correct = loop.correct("run-001", {
      by: "Reviewer One",
      values: {},
      answers: { polite: true },
    });
    expect(await rejection(correct)).toBe("invalid_review");
  });

  it("refuses answers on a contract with no judgment", async () => {
    const { loop } = await setup(answering(ok()).source);
    const { runId } = await loop.startRun("toy_plain", { orderId: "order-001" });
    await loop.submit(runId, "as_is");
    const approval = loop.approve(runId, {
      by: "Reviewer One",
      offerSeq: 1,
      answers: { warm: true },
    });
    // No offer to approve comes first; a correction reaches the answers.
    expect(await rejection(approval)).toBe("stale_approval");
    const correction = loop.correct(runId, {
      by: "Reviewer One",
      values: { customer: ORDER.customer },
      answers: { warm: true },
    });
    expect(await rejection(correction)).toBe("invalid_review");
  });

  it("takes a verdict on a judgment flag, recorded with the questions it rests on", async () => {
    const { ledger, loop } = await inReview({ tone: "curt" });
    await loop.approve("run-001", {
      by: "Reviewer One",
      offerSeq: 3,
      verdicts: [{ checkId: "judgment", path: ["letter"], verdict: "wrong" }],
    });
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed?.verdicts).toEqual([
      { checkId: "judgment", path: ["letter"], questions: ["tone"], verdict: "wrong" },
    ]);
  });

  it("needs the questions when two judgment flags share a path", async () => {
    const { ledger, loop } = await inReview({ tone: "curt", sincere: false });
    const verdict = (questions?: string[]) =>
      loop.approve("run-001", {
        by: "Reviewer One",
        offerSeq: 3,
        verdicts: [
          {
            checkId: "judgment",
            path: ["letter"],
            ...(questions === undefined ? {} : { questions }),
            verdict: "right",
          },
        ],
      });
    expect(await rejection(verdict())).toBe("invalid_review");
    expect(await rejection(verdict(["warm"]))).toBe("invalid_review");
    await verdict(["sincere"]);
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed?.verdicts).toEqual([
      { checkId: "judgment", path: ["letter"], questions: ["sincere"], verdict: "right" },
    ]);
  });

  it("refuses two verdicts on one judgment flag", async () => {
    const { loop } = await inReview({ tone: "curt" });
    const once = { checkId: "judgment", path: ["letter"], verdict: "right" as const };
    const twice = loop.approve("run-001", {
      by: "Reviewer One",
      offerSeq: 3,
      verdicts: [once, { ...once, questions: ["tone"] }],
    });
    expect(await rejection(twice)).toBe("invalid_review");
  });

  it("takes a verdict on a judgment flag when correcting the offer it was on", async () => {
    const { ledger, loop } = await inReview({ tone: "curt" });
    await loop.correct("run-001", {
      by: "Reviewer One",
      values: { letter: `${NAMED} With thanks.` },
      citations: { letter: cite("customer") },
      verdicts: [{ checkId: "judgment", path: ["letter"], questions: ["tone"], verdict: "right" }],
    });
    const [reviewed] = of(await ledger.events("run-001"), "reviewed");
    expect(reviewed?.verdicts).toEqual([
      { checkId: "judgment", path: ["letter"], questions: ["tone"], verdict: "right" },
    ]);
  });
});
