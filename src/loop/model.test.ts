import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  extracted,
  hashJson,
  type JudgmentReply,
  judgmentRequest,
  lookup,
  type Source,
} from "../contract/index.ts";
import {
  MemoryLedger,
  type Rung,
  type StoredDecision,
  type StoredEvent,
  type StoredEventOf,
  type StoredFinding,
} from "../ledger/index.ts";
import { validate } from "../validate/index.ts";
import {
  type OfferInput,
  type ReviewApi,
  type RunApi,
  RunError,
  type RunErrorCode,
  type RunStatus,
} from "./api.ts";
import { createLoop } from "./loop.ts";

/**
 * Random sequences of agent and reviewer calls, of a person's decisions on rungs, and of the
 * answers a judgment's model gives, against a loop over a memory ledger. After every call, each
 * run's history and each population's rung and spot checks are held to the rules, read
 * straight from the ledger rather than from anything the loop reports, and the loop's own
 * status is held to the model's.
 */

const ORDER = { customer: "Customer 1", total: 3000 };

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: () => ORDER,
});

const contract = defineContract({
  name: "toy_order",
  version: 1,
  source: import.meta.url,
  description: "The customer and total of one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int()),
  },
  checks: [
    {
      id: "total_matches_order",
      severity: "blocker",
      covers: ["total"],
      gate: true,
      run: (v, context) => {
        const total = context.recorded("get_order").at(-1)?.result.total;
        return v.total === total ? [] : [{ path: "total", message: `Not the order's ${total}` }];
      },
    },
    {
      id: "total_is_round",
      severity: "flag",
      covers: ["total"],
      run: (v) => (v.total % 100 === 0 ? [] : [{ path: "total", message: "Not round" }]),
    },
  ],
});

type Tone = "formal" | "casual" | "curt";

/**
 * A judged contract: a revisable flag check, and a judgment with a revisable question (`warm`)
 * and one the agent may not revise against (`tone`), whose `casual` answer is only info.
 */
const note = defineContract({
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "The customer of one order and a note to them.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
  fields: {
    customer: extracted(z.string()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "note_not_empty",
      severity: "blocker",
      covers: ["note"],
      gate: true,
      run: (v) => (v.note.trim() === "" ? [{ path: "note", message: "Empty" }] : []),
    },
    {
      id: "note_names_customer",
      severity: "flag",
      revise: true,
      covers: ["note", "customer"],
      run: (v) =>
        v.note.includes(v.customer) ? [] : [{ path: "note", message: "Name the customer" }],
    },
  ],
  judgment: {
    model: { provider: "synthetic", id: "judge-1" },
    questions: {
      warm: {
        ask: "Does the note read warm?",
        covers: ["note"],
        answer: z.boolean(),
        revise: true,
      },
      tone: {
        ask: "Which tone does it take?",
        covers: ["note"],
        answer: z.enum(["formal", "casual", "curt"]),
      },
    },
    judge: (answers: { warm: boolean; tone: Tone }) => [
      ...(answers.warm
        ? []
        : [
            {
              severity: "flag" as const,
              questions: ["warm" as const],
              path: "note",
              message: "Cold",
            },
          ]),
      ...(answers.tone === "curt"
        ? [
            {
              severity: "flag" as const,
              questions: ["tone" as const],
              path: "note",
              message: "Curt",
            },
          ]
        : []),
      ...(answers.tone === "casual"
        ? [
            {
              severity: "info" as const,
              questions: ["tone" as const],
              path: "note",
              message: "Casual",
            },
          ]
        : []),
    ],
  },
});

const LIMIT = 3;
// Small, so sequences of 60 calls reach the Nth clean run at auto, and the clean runs after
// it, often enough to catch a count that drifts; the unit tests hold the default of 20.
const EVERY = 2;
// Two populations of the unjudged contract, so a count that strays across them is caught, and
// one of the judged contract.
const TARGETS = ["a", "b", "j"] as const;
type Target = (typeof TARGETS)[number];
const JUDGED: Target = "j";
const contractOf = (target: Target): AnyContract => (target === JUDGED ? note : contract);
const populationOf = (target: Target) => `${contractOf(target).name}@1 label=${target}`;
const cite = (at: string) => [{ source: "get_order-1", at }];

const OFFERS = {
  clean: { values: ORDER, citations: { customer: cite("customer"), total: cite("total") } },
  blocked: { values: { total: 1234 }, citations: { total: cite("total") } },
  // A derived value with no citation draws a flag and nothing else.
  flagged: { values: { total: ORDER.total }, citations: {} },
  incomplete: { values: { customer: ORDER.customer }, citations: { customer: cite("customer") } },
} satisfies Record<string, OfferInput>;

const noteOffer = (text: string, cited = true): OfferInput => ({
  values: { customer: ORDER.customer, note: text },
  citations: { customer: cite("customer"), ...(cited ? { note: cite("customer") } : {}) },
});

/** Offers that make a whole note on their own; each wording is its own judgment request. */
const NOTE_OFFERS = {
  clean: noteOffer("Thanks, Customer 1."),
  revised: noteOffer("Thank you so much, Customer 1."),
  // The revisable check fires: the note doesn't name the customer.
  unnamed: noteOffer("Thanks for your order."),
  // Uncited, a flag the agent may not revise against.
  uncited: noteOffer("Thanks again, Customer 1.", false),
  blocked: noteOffer(" "),
  incomplete: OFFERS.incomplete,
} satisfies Record<string, OfferInput>;

/** Offers that make a whole draft on their own, for a run done in one offer. */
const DRAFTS = {
  clean: OFFERS.clean,
  flagged: { values: ORDER, citations: { customer: cite("customer") } },
  blocked: { values: { ...ORDER, total: 1234 }, citations: OFFERS.clean.citations },
  incomplete: OFFERS.incomplete,
} satisfies Record<string, OfferInput>;

const CORRECTIONS = {
  fix: { values: { total: ORDER.total }, citations: { total: cite("total") } },
  break: { values: { total: 1 }, citations: { total: cite("total") } },
  nothing: { values: {}, citations: {} },
};

const NOTE_CORRECTIONS = {
  fix: { values: { note: "Thanks, Customer 1." }, citations: { note: cite("customer") } },
  break: { values: { note: "" }, citations: { note: cite("customer") } },
  nothing: { values: {}, citations: {} },
};

/**
 * What the judgment's model says next: answers, an error it reports, a throw, answers that
 * don't parse by the questions, or a reply that isn't one at all.
 */
type Reply =
  | { readonly kind: "ok"; readonly warm: boolean; readonly tone: Tone }
  | { readonly kind: "fail" | "throw" | "unparsed" | "malformed" };

/** What the model says when no command queued a reply: warm and formal, nothing to find. */
const DEFAULT_REPLY: Reply = { kind: "ok", warm: true, tone: "formal" };

interface ModelRun {
  readonly id: string;
  readonly population: string;
  readonly target: Target;
  status: RunStatus;
  /** Whether a submit sent the run back to revise against a flag. */
  revised: boolean;
}

interface Model {
  readonly runs: ModelRun[];
  /** Each population's rung, as the person's decisions left it; absent is assist. */
  readonly rungs: Record<string, Rung>;
  /** Each population's clean submits at auto so far. */
  readonly cleanAtAuto: Record<string, number>;
}

/** The judgment source's side: the replies queued for it, and how often it was asked. */
interface Judge {
  readonly replies: Reply[];
  calls: number;
}

interface Real {
  readonly loop: RunApi & ReviewApi;
  readonly ledger: MemoryLedger;
  /** The loop's clock, which decisions share, so the ledger orders them among the events. */
  readonly now: () => string;
  readonly judge: Judge;
}

/** How often each outcome was reached, so a run that never reaches one fails loudly. */
const reached = {
  settledByApproval: 0,
  settledByCorrection: 0,
  override: 0,
  exhausted: 0,
  rejected: 0,
  staleRefused: 0,
  blockedRefused: 0,
  promote: 0,
  keep: 0,
  demote: 0,
  settledAtAuto: 0,
  spotChecked: 0,
  flaggedAtAuto: 0,
  asIsAtAuto: 0,
  blockedAtAuto: 0,
  exhaustedAtAuto: 0,
  judgedRevise: 0,
  checkRevise: 0,
  revisedAtAuto: 0,
  revisedSettledByPerson: 0,
  judgmentFailed: 0,
  judgmentReused: 0,
  judgmentFlagged: 0,
  judgmentInfoSettled: 0,
  judgmentVerdict: 0,
  answersRecorded: 0,
  correctedJudged: 0,
};

const rungIn = (model: Model, population: string): Rung => model.rungs[population] ?? "assist";

async function refusal(promise: Promise<unknown>, code: RunErrorCode): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RunError);
  expect((error as RunError).code).toBe(code);
}

/** The judgment source the loop is given: it answers with whatever the commands queued. */
function judgmentSource(judge: Judge) {
  return async (): Promise<JudgmentReply> => {
    judge.calls += 1;
    const reply = judge.replies.shift() ?? DEFAULT_REPLY;
    switch (reply.kind) {
      case "ok":
        return {
          ok: true,
          answers: { warm: reply.warm, tone: reply.tone },
          cached: false,
          costUsd: 0.01,
        };
      case "fail":
        return { ok: false, error: "Synthetic outage", costUsd: 0 };
      case "throw":
        throw new Error("Synthetic connection reset");
      case "unparsed":
        return { ok: true, answers: { warm: "maybe", tone: "loud" }, cached: false, costUsd: 0.01 };
      case "malformed":
        return { ok: "yes" } as unknown as JudgmentReply;
    }
  };
}

/** The answers a reply carries, or undefined when the judgment couldn't answer. */
function answersOf(reply: Reply): Record<string, unknown> | undefined {
  if (reply.kind === "ok") return { warm: reply.warm, tone: reply.tone };
  if (reply.kind === "unparsed") return { warm: "maybe", tone: "loud" };
  return undefined;
}

type Act = (real: Real, run: ModelRun, model: Model) => Promise<RunStatus>;

/**
 * A call on one of the model's four latest runs, picked by index, that returns the run's new
 * status. Older runs have mostly closed; calls on them would only repeat the same refusals.
 */
function onRun(label: string, index: number, act: Act): fc.AsyncCommand<Model, Real> {
  return {
    check: (model) => model.runs.length > 0,
    async run(model, real) {
      const recent = Math.min(model.runs.length, 4);
      const run = model.runs[model.runs.length - 1 - (index % recent)];
      if (run === undefined) throw new Error("check() guarantees a run");
      run.status = await act(real, run, model);
      await holdsTheRules(model, real);
    },
    toString: () => `${label}@${index}`,
  };
}

// Keeps a few runs in play at once, so calls on one run interleave with calls on another.
const roomForARun = (model: Model) =>
  model.runs.filter((run) => run.status === "open" || run.status === "review").length < 3;

async function started(real: Real, model: Model, target: Target): Promise<ModelRun> {
  const { runId } = await real.loop.startRun(
    contractOf(target).name,
    { orderId: "order-001" },
    { label: target },
  );
  await real.loop.lookup(runId, "get_order", { orderId: "order-001" });
  const run: ModelRun = {
    id: runId,
    population: populationOf(target),
    target,
    status: "open",
    revised: false,
  };
  model.runs.push(run);
  return run;
}

function startRun(target: Target): fc.AsyncCommand<Model, Real> {
  return {
    check: roomForARun,
    async run(model, real) {
      await started(real, model, target);
      await holdsTheRules(model, real);
    },
    toString: () => `startRun(${target})`,
  };
}

/**
 * An agent that does its run straight through: starts it, makes one offer and submits. A spot
 * check needs N clean runs at auto in one population, and each rule at auto needs its kind of
 * submit made while the population is there; scattered calls on several runs reach both too
 * rarely to test.
 */
function straightRun(
  target: Target,
  draft: OfferInput,
  kind: string,
  mode: "complete" | "as_is",
): fc.AsyncCommand<Model, Real> {
  return {
    check: roomForARun,
    async run(model, real) {
      const run = await started(real, model, target);
      await real.loop.offer(run.id, draft);
      run.status = await submitOpen(real, run, model, mode);
      await holdsTheRules(model, real);
    },
    toString: () => `straightRun(${target}, ${kind}, ${mode})`,
  };
}

/**
 * An agent sent back to revise: a judged note the model first answers with `first`, revised
 * and submitted again under `second`. The revision rules need a revise reason and a submit after
 * it, which scattered calls reach too rarely to test.
 */
function revisingRun(first: Reply, second: Reply, start: keyof typeof NOTE_OFFERS) {
  return {
    check: roomForARun,
    async run(model: Model, real: Real) {
      const run = await started(real, model, JUDGED);
      await real.loop.offer(run.id, NOTE_OFFERS[start]);
      real.judge.replies.push(first);
      run.status = await submitOpen(real, run, model, "complete");
      if (run.status === "open") {
        real.judge.replies.length = 0;
        real.judge.replies.push(second);
        await real.loop.offer(run.id, NOTE_OFFERS.revised);
        run.status = await submitOpen(real, run, model, "complete");
      }
      real.judge.replies.length = 0;
      await holdsTheRules(model, real);
    },
    toString: () => `revisingRun(${JSON.stringify(first)}, ${JSON.stringify(second)}, ${start})`,
  } satisfies fc.AsyncCommand<Model, Real>;
}

/** Queues what the judgment's model says the next time it's asked. */
function queueReply(reply: Reply): fc.AsyncCommand<Model, Real> {
  return {
    check: () => true,
    async run(_model, real) {
      real.judge.replies.push(reply);
    },
    toString: () => `queueReply(${JSON.stringify(reply)})`,
  };
}

const MOVES = { promote: "auto", demote: "assist" } as const;

/**
 * A person's decision on a population's rung, made from the rung the model says it's at; a
 * stale `from` would be refused by the ledger and fail the run.
 */
function decide(
  target: Target,
  action: "promote" | "keep" | "demote",
): fc.AsyncCommand<Model, Real> {
  const population = populationOf(target);
  const fits = (model: Model) => action === "keep" || rungIn(model, population) !== MOVES[action];
  return {
    check: fits,
    async run(model, real) {
      const from = rungIn(model, population);
      const to = action === "keep" ? from : MOVES[action];
      const content = { population, runs: model.runs.length, note: "synthetic" };
      await real.ledger.decide({
        type: "decided",
        population,
        at: real.now(),
        by: { kind: "person", name: "reviewer-one" },
        action,
        from,
        to,
        reason: "The synthetic readings say so.",
        case: { hash: hashJson(content), content },
      });
      model.rungs[population] = to;
      reached[action] += 1;
      await holdsTheRules(model, real);
    },
    toString: () => `${action}(${target})`,
  };
}

/** An offer: the order's to a run of the unjudged contract, the note's to a judged run. */
function offer(index: number, order: OfferInput, noted: OfferInput, label: string) {
  return onRun(label, index, async ({ loop }, { id: runId, status, target }) => {
    const sent = target === JUDGED ? noted : order;
    if (status !== "open") {
      await refusal(loop.offer(runId, sent), "run_closed");
      return status;
    }
    await loop.offer(runId, sent);
    return "open";
  });
}

function submit(index: number, mode: "complete" | "as_is") {
  return onRun(`submit(${mode})`, index, async (real, run, model) => {
    if (run.status !== "open") {
      await refusal(real.loop.submit(run.id, mode), "run_closed");
      return run.status;
    }
    return submitOpen(real, run, model, mode);
  });
}

/** The sources a run had recorded by an event: the ones an offer there was validated against. */
function sourcesBefore(events: readonly StoredEvent[], seq: number): Source[] {
  return events.flatMap((event): Source[] =>
    event.type === "lookup_called" && event.result.ok && event.seq < seq
      ? [
          {
            id: event.result.sourceId,
            kind: "lookup",
            lookup: event.lookup,
            args: event.args,
            content: event.result.content,
          },
        ]
      : [],
  );
}

/** The judgment's findings on an offer, from the answers given, as validation reports them. */
function judgmentFindings(
  events: readonly StoredEvent[],
  offer: StoredEventOf<"offer_made">,
  answers: Readonly<Record<string, unknown>>,
): StoredFinding[] {
  const validation = validate(note, offer.draft, {
    input: { orderId: "order-001" },
    startedAt: events[0]?.at ?? "",
    sources: sourcesBefore(events, offer.seq),
    answers,
  });
  return validation.findings
    .filter((finding) => finding.checkKind === "judgment")
    .map((finding) => JSON.parse(JSON.stringify(finding)) as StoredFinding);
}

/**
 * What a submit's judgment should be, worked out from the run's history and the reply queued
 * next rather than from what the loop does: none for an unjudged contract or a draft with a
 * gap or a blocker; otherwise the answers the run already recorded for this request, or the
 * next reply's, which costs a call.
 */
function expectedJudgment(
  events: readonly StoredEvent[],
  target: Target,
  offer: StoredEventOf<"offer_made"> | undefined,
  next: Reply,
): {
  readonly called: boolean;
  readonly reused: boolean;
  readonly outcome: { ok: true; findings: StoredFinding[] } | { ok: false } | undefined;
} {
  if (target !== JUDGED || offer === undefined || stands(offer)) {
    return { called: false, reused: false, outcome: undefined };
  }
  const { key } = judgmentRequest(note, offer.draft, {
    sources: sourcesBefore(events, offer.seq),
  });
  const earlier = events.findLast(
    (e): e is StoredEventOf<"judged"> => e.type === "judged" && e.key === key && e.result.ok,
  );
  const answers =
    earlier?.result.ok === true ? earlier.result.answers : (answersOf(next) ?? undefined);
  const called = earlier === undefined;
  if (answers === undefined) return { called, reused: false, outcome: { ok: false } };
  return {
    called,
    reused: !called,
    outcome: { ok: true, findings: judgmentFindings(events, offer, answers) },
  };
}

/** Submits an open run and holds the result to the model's rung, judgment and clean-run count. */
async function submitOpen(
  { loop, ledger, judge }: Real,
  run: ModelRun,
  model: Model,
  mode: "complete" | "as_is",
): Promise<RunStatus> {
  const { id: runId, population, target } = run;
  const rung = rungIn(model, population);
  const events = await ledger.events(runId);
  const latest = events.filter(isOffer).at(-1);
  const expected = expectedJudgment(events, target, latest, judge.replies[0] ?? DEFAULT_REPLY);
  const findings = [
    ...(latest?.validation.findings ?? []),
    ...(expected.outcome?.ok === true ? expected.outcome.findings : []),
  ];
  const revisable = findings.some((f) => f.severity === "flag" && f.revise === true);
  const missing = latest === undefined || latest.validation.missing.length > 0;
  const goesBack =
    revisable || findings.some((f) => f.severity === "blocker") || (missing && mode === "complete");
  const revisedBefore = run.revised;
  const clean =
    !goesBack &&
    mode === "complete" &&
    latest !== undefined &&
    findings.every((f) => f.severity === "info") &&
    expected.outcome?.ok !== false &&
    !revisedBefore;

  const callsBefore = judge.calls;
  const result = await loop.submit(runId, mode);
  // The model is asked only for a request the run has no answers to, and at most once.
  expect(judge.calls - callsBefore).toBe(expected.called ? 1 : 0);
  expect(result.blockedSubmits).toBeLessThanOrEqual(LIMIT);
  const kinds = result.reasons.map((reason) => reason.kind);
  if (kinds.includes("exhausted")) reached.exhausted += 1;
  if (expected.reused) reached.judgmentReused += 1;
  if (expected.outcome?.ok === false) reached.judgmentFailed += 1;
  if (
    expected.outcome?.ok === true &&
    expected.outcome.findings.some((f) => f.severity === "flag")
  ) {
    reached.judgmentFlagged += 1;
  }

  if (goesBack) {
    expect(result.result === "blocked" || kinds.includes("exhausted")).toBe(true);
    expect(kinds.includes("revise")).toBe(revisable);
    // A failed judgment is a reason only when the work goes to a person: here, on exhaustion.
    expect(kinds.includes("judgment_failed")).toBe(
      expected.outcome?.ok === false && kinds.includes("exhausted"),
    );
    if (revisable) {
      run.revised = true;
      for (const reason of result.reasons) {
        if (reason.kind !== "revise") continue;
        if (reason.finding.checkKind === "judgment") reached.judgedRevise += 1;
        else reached.checkRevise += 1;
      }
    }
  } else {
    expect(kinds).not.toContain("revise");
    if (revisedBefore) expect(kinds).toContain("revised");
    if (expected.outcome?.ok === false) expect(kinds).toContain("judgment_failed");
  }

  if (rung === "auto" && clean) {
    // At auto a clean submit settles by itself, unless it's the population's Nth.
    const count = (model.cleanAtAuto[population] ?? 0) + 1;
    model.cleanAtAuto[population] = count;
    if (count % EVERY === 0) {
      expect(result).toMatchObject({
        result: "review",
        reasons: [{ kind: "spot_check", every: EVERY }],
      });
      reached.spotChecked += 1;
    } else {
      expect(result).toMatchObject({ result: "settled", reasons: [] });
      reached.settledAtAuto += 1;
      if (findings.length > 0) reached.judgmentInfoSettled += 1;
    }
  } else {
    // At assist, or on anything flagged, blocked, as is, exhausted, revised or unjudged,
    // nothing settles by itself, and nothing is a spot check.
    expect(result.result).not.toBe("settled");
    expect(kinds).not.toContain("spot_check");
    // Counted by what was submitted rather than by the reasons returned, so a loop that drops
    // a reason can't hide the case from the count.
    if (rung === "auto") {
      const flagged =
        latest !== undefined &&
        !stands(latest) &&
        latest.validation.findings.some((f) => f.severity === "flag");
      if (mode === "complete" && flagged) reached.flaggedAtAuto += 1;
      if (mode === "as_is") reached.asIsAtAuto += 1;
      if (result.result === "blocked") reached.blockedAtAuto += 1;
      if (kinds.includes("exhausted")) reached.exhaustedAtAuto += 1;
      if (revisedBefore && !goesBack) reached.revisedAtAuto += 1;
    }
  }
  return result.result === "blocked" ? "open" : result.result;
}

/** The flags a person saw on an offer, the judgment's from its latest judged submit included. */
function flagsOn(events: readonly StoredEvent[], offer: StoredEventOf<"offer_made">) {
  const judged = events.findLast(
    (e): e is StoredEventOf<"submitted"> =>
      e.type === "submitted" && e.offerSeq === offer.seq && e.judgment !== undefined,
  );
  return [...offer.validation.findings, ...(judged?.judgment?.findings ?? [])].filter(
    (f) => f.severity === "flag",
  );
}

function approve(index: number, stale: boolean) {
  return onRun(
    `approve(${stale ? "stale" : "current"})`,
    index,
    async ({ loop }, { id: runId, status, target, revised }) => {
      const detail = await loop.show(runId);
      const offers = detail.history.filter(isOffer);
      const latest = offers.at(-1);
      const flags = latest === undefined ? [] : flagsOn(detail.history, latest);
      const verdicts = flags.map(({ checkId, path, questions }) => ({
        checkId,
        path,
        ...(questions === undefined ? {} : { questions }),
        verdict: "right" as const,
      }));
      // A reviewer of a judged run gives their own answers; a run of another contract has no
      // questions to answer.
      const answers = target === JUDGED ? { answers: { warm: true, tone: "formal" } } : {};
      // A stale approval names an earlier offer when there is one, and any other seq otherwise.
      const seq = stale ? (offers.at(-2)?.seq ?? (latest?.seq ?? 2) - 1) : (latest?.seq ?? 1);
      const approval = loop.approve(runId, {
        by: "Reviewer One",
        offerSeq: seq,
        verdicts,
        ...answers,
      });
      if (status !== "review") {
        await refusal(approval, "not_in_review");
        return status;
      }
      if (stale || latest === undefined) {
        await refusal(approval, "stale_approval");
        reached.staleRefused += 1;
        return status;
      }
      if (stands(latest)) {
        await refusal(approval, "blocked_draft");
        reached.blockedRefused += 1;
        return status;
      }
      expect((await approval).status).toBe("settled");
      reached.settledByApproval += 1;
      if (revised) reached.revisedSettledByPerson += 1;
      if (verdicts.some((v) => v.checkId === "judgment")) reached.judgmentVerdict += 1;
      if (target === JUDGED) reached.answersRecorded += 1;
      return "settled";
    },
  );
}

function correct(index: number, kind: keyof typeof CORRECTIONS, override: boolean) {
  const label = `correct(${kind}${override ? ", override" : ""})`;
  return onRun(label, index, async ({ loop, ledger, judge }, { id: runId, status, target }) => {
    const callsBefore = judge.calls;
    const correction = loop.correct(runId, {
      by: "Reviewer Two",
      ...(target === JUDGED ? NOTE_CORRECTIONS[kind] : CORRECTIONS[kind]),
      ...(override ? { override: { reason: "The order system is behind." } } : {}),
    });
    if (status !== "review") {
      await refusal(correction, "not_in_review");
      return status;
    }
    const result = await correction;
    // A correction is a person's own judgment: the model is never asked about it.
    expect(judge.calls).toBe(callsBefore);
    if (target === JUDGED) reached.correctedJudged += 1;
    if (override) expect(result.status).toBe("settled");
    if (result.status === "settled") reached.settledByCorrection += 1;
    const reviewed = (await ledger.events(runId)).findLast((e) => e.type === "reviewed");
    if (reviewed?.type === "reviewed" && reviewed.override !== undefined) reached.override += 1;
    return result.status;
  });
}

function reject(index: number) {
  return onRun("reject", index, async ({ loop }, { id: runId, status }) => {
    const rejection = loop.reject(runId, { by: "Reviewer One", reason: "Not this order." });
    if (status !== "review") {
      await refusal(rejection, "not_in_review");
      return status;
    }
    expect((await rejection).status).toBe("rejected");
    reached.rejected += 1;
    return "rejected";
  });
}

const isOffer = (e: StoredEvent): e is StoredEventOf<"offer_made"> => e.type === "offer_made";
const isSubmit = (e: StoredEvent): e is StoredEventOf<"submitted"> => e.type === "submitted";
const isJudged = (e: StoredEvent): e is StoredEventOf<"judged"> => e.type === "judged";

function stands(offer: StoredEventOf<"offer_made">): boolean {
  const { findings, missing } = offer.validation;
  return missing.length > 0 || findings.some((finding) => finding.severity === "blocker");
}

/** Nothing for a person to see: no blocker, no flag, no gap. */
function isClean(offer: StoredEventOf<"offer_made">): boolean {
  const { findings, missing } = offer.validation;
  return missing.length === 0 && findings.every((finding) => finding.severity === "info");
}

/** The flags a submit sent back to revise against. */
function reviseFindings(submitted: StoredEventOf<"submitted">): StoredFinding[] {
  return submitted.reasons.flatMap((reason) => (reason.kind === "revise" ? [reason.finding] : []));
}

/**
 * The rung a population was at when something happened, by the decisions recorded before it.
 * Decisions and events share one clock that never repeats, so the order is never in doubt.
 */
function rungAt(decisions: readonly StoredDecision[], at: string): Rung {
  return decisions.filter((d) => Date.parse(d.at) < Date.parse(at)).at(-1)?.to ?? "assist";
}

/** The rules, over every run's history and every population's decisions as the ledger holds them. */
async function holdsTheRules(model: Model, { loop, ledger }: Real): Promise<void> {
  for (const run of model.runs) {
    const events = await ledger.events(run.id);
    const at = (seq: number | undefined) => events.find((e) => e.seq === seq);
    const start = events[0];
    if (start?.type !== "run_started") throw new Error(`${run.id} has no start`);
    const decisions = await ledger.decisions({ population: start.population });
    const submits = events.filter(isSubmit);
    const revisedAt = submits.find((s) => reviseFindings(s).length > 0)?.seq;

    // 1. A run never settles twice.
    const settlements = events.filter((e) => e.type === "settled");
    expect(settlements.length).toBeLessThanOrEqual(1);

    for (const settled of settlements) {
      const offer = at(settled.offerSeq);
      const via = at(settled.via.seq);
      if (offer?.type !== "offer_made") throw new Error("A settlement names no offer");

      // 3. Never a newer offer on an older approval or submit: the settlement names the latest
      // offer made before what settled it.
      const latestBefore = events.filter((e) => isOffer(e) && e.seq < settled.via.seq).at(-1);
      expect(settled.offerSeq).toBe(latestBefore?.seq);

      // 8. No run that revised against a flag or a judgment finding settles without a person.
      if (revisedAt !== undefined) {
        expect(via?.type).toBe("reviewed");
        expect(via?.by.kind).toBe("person");
      }

      if (via?.type === "submitted") {
        // 4. Never by itself at assist, nor over anything a person should see: a run settles
        // with no person only on a clean draft submitted complete at auto, with no reason given,
        // and, for a judged contract, a judgment that found nothing but info.
        expect(rungAt(decisions, via.at)).toBe("auto");
        expect(via).toMatchObject({
          mode: "complete",
          result: "settled",
          reasons: [],
          offerSeq: offer.seq,
        });
        expect(isClean(offer)).toBe(true);
        if (run.target === JUDGED) {
          expect(via.judgment?.findings.every((f) => f.severity === "info")).toBe(true);
        }
        expect(settled.by).toEqual({ kind: "agent" });
        continue;
      }
      if (via?.type !== "reviewed")
        throw new Error("A settlement came through no submit or review");
      expect(via.offerSeq).toBe(latestBefore?.seq);
      expect(via.by.kind).toBe("person");
      expect(settled.by).toEqual(via.by);

      // 2. Never over a blocker or a gap, unless a person's correction recorded an override.
      if (stands(offer)) {
        expect(via).toMatchObject({ action: "correct", offerSeq: offer.seq });
        expect(via.override?.reason).toEqual(expect.any(String));
      }
    }

    // 5. Never past the blocked-submit limit: the submit that reaches it suspends the run, and
    // nothing is submitted after.
    const blocked = submits.filter(
      (s) => s.result === "blocked" || s.reasons.some((r) => r.kind === "exhausted"),
    );
    expect(blocked.length).toBeLessThanOrEqual(start.blockedSubmitLimit);
    blocked.forEach((submitted, i) => {
      const exhausted = submitted.reasons.find((r) => r.kind === "exhausted");
      if (i + 1 < start.blockedSubmitLimit) expect(exhausted).toBeUndefined();
      else expect(exhausted).toEqual({ kind: "exhausted", blockedSubmits: i + 1, limit: LIMIT });
    });
    if (blocked.length === start.blockedSubmitLimit) expect(submits.at(-1)).toBe(blocked.at(-1));

    // 9. The judgment never runs on a correction or over a blocker: each judged event answers
    // an agent's offer with no gap or blocker, inside the agent's submit that follows it.
    for (const judged of events.filter(isJudged)) {
      const offer = at(judged.offerSeq);
      if (offer?.type !== "offer_made") throw new Error("A judgment names no offer");
      expect(offer.by).toEqual({ kind: "agent" });
      expect(stands(offer)).toBe(false);
      expect(judged.by).toEqual({ kind: "automated", name: "synthetic/judge-1" });
      expect(at(judged.seq + 1)).toMatchObject({ type: "submitted", by: { kind: "agent" } });
    }
    for (const offer of events.filter(isOffer)) {
      // No offer's own validation, the agent's or a person's, ever holds a judgment finding.
      expect(offer.validation.findings.every((f) => f.checkKind !== "judgment")).toBe(true);
    }

    const revisedSoFar = new Map<string, StoredFinding>();
    for (const submitted of submits) {
      const offer = at(submitted.offerSeq);
      const judgment = submitted.judgment;
      const failed = submitted.reasons.some((r) => r.kind === "judgment_failed");

      // 10. Every judged submit's judgment is preceded by its judged event, which answered
      // this offer's request; its findings are what the judge makes of those answers.
      if (judgment !== undefined) {
        if (offer?.type !== "offer_made") throw new Error("A judgment on no offer");
        expect(stands(offer)).toBe(false);
        expect(judgment.judgedSeq).toBeLessThan(submitted.seq);
        const judged = at(judgment.judgedSeq);
        if (judged?.type !== "judged" || !judged.result.ok) throw new Error("No answers judged");
        const request = judgmentRequest(note, offer.draft, {
          sources: sourcesBefore(events, offer.seq),
        });
        expect(judged.key).toBe(request.key);
        expect(judgment.findings).toEqual(judgmentFindings(events, offer, judged.result.answers));
      }
      // A judged contract's complete, unblocked offer is always judged, or its failure shown.
      if (run.target === JUDGED && offer?.type === "offer_made" && !stands(offer)) {
        const previous = at(submitted.seq - 1);
        const answered = judgment !== undefined;
        const failedJustNow = previous?.type === "judged" && !previous.result.ok;
        expect(answered !== failedJustNow).toBe(true);
        if (failedJustNow && submitted.result !== "blocked") expect(failed).toBe(true);
      }
      if (failed) expect(judgment).toBeUndefined();

      // 11. Info findings never change a route: no reason ever rests on one.
      for (const reason of submitted.reasons) {
        if ("finding" in reason) expect(reason.finding.severity).not.toBe("info");
      }
      // A revise reason rests on a revisable flag the submit's draft carries.
      const carried = [
        ...(offer?.type === "offer_made" ? offer.validation.findings : []),
        ...(judgment?.findings ?? []),
      ];
      for (const finding of reviseFindings(submitted)) {
        expect(finding).toMatchObject({ severity: "flag", revise: true });
        expect(carried).toContainEqual(finding);
      }

      // 12. Once a run revised, every later submit that isn't blocked shows a person what it
      // revised against.
      if (revisedSoFar.size > 0 && submitted.result !== "blocked") {
        expect(submitted.reasons).toContainEqual({
          kind: "revised",
          findings: [...revisedSoFar.values()],
        });
        expect(submitted.result).not.toBe("settled");
      }
      for (const finding of reviseFindings(submitted)) {
        revisedSoFar.set(JSON.stringify(finding), finding);
      }
    }

    expect((await loop.getRun(run.id)).status).toBe(run.status);
  }

  for (const target of TARGETS) {
    const population = populationOf(target);
    const decisions = await ledger.decisions({ population });

    // 6. No rung changes without a person's recorded decision: the rung is where the last
    // decision left it, each decision starts where the one before ended, and only the
    // decision commands moved the model's rung.
    const rung = await ledger.rungOf(population);
    expect(rung).toBe(decisions.at(-1)?.to ?? "assist");
    expect(rung).toBe(rungIn(model, population));
    decisions.forEach((decision, i) => {
      expect(decision.by.kind).toBe("person");
      expect(decision.from).toBe(decisions[i - 1]?.to ?? "assist");
    });

    // 7. Spot checks: across the population's submits in the order they were made, the clean
    // ones at auto settle by themselves, but for every Nth, which goes to a person as a spot
    // check; no other submit is a spot check or settles by itself. A clean submit of a judged
    // contract is one whose judgment found nothing but info, on a run that never revised.
    const submits: {
      submitted: StoredEventOf<"submitted">;
      offer: StoredEvent | undefined;
      revisedBefore: boolean;
    }[] = [];
    for (const start of await ledger.runs({ population })) {
      const events = await ledger.events(start.runId);
      let revised = false;
      for (const submitted of events.filter(isSubmit)) {
        submits.push({
          submitted,
          offer: events.find((e) => e.seq === submitted.offerSeq),
          revisedBefore: revised,
        });
        if (reviseFindings(submitted).length > 0) revised = true;
      }
    }
    submits.sort((x, y) => Date.parse(x.submitted.at) - Date.parse(y.submitted.at));
    let clean = 0;
    for (const { submitted, offer, revisedBefore } of submits) {
      const kinds = submitted.reasons.map((reason) => reason.kind);
      const atAuto = rungAt(decisions, submitted.at) === "auto";
      const judgedClean =
        target !== JUDGED ||
        submitted.judgment?.findings.every((f) => f.severity === "info") === true;
      if (
        !(
          atAuto &&
          submitted.mode === "complete" &&
          offer?.type === "offer_made" &&
          isClean(offer) &&
          judgedClean &&
          !revisedBefore
        )
      ) {
        expect(submitted.result).not.toBe("settled");
        expect(kinds).not.toContain("spot_check");
        // At assist a person sees every run that reaches review, whatever sent it there.
        if (!atAuto && submitted.result === "review" && !kinds.includes("exhausted")) {
          expect(kinds).toContain("assist");
        }
        continue;
      }
      clean += 1;
      expect(submitted).toMatchObject(
        clean % EVERY === 0
          ? { result: "review", reasons: [{ kind: "spot_check", every: EVERY }] }
          : { result: "settled", reasons: [] },
      );
    }
    expect(clean).toBe(model.cleanAtAuto[population] ?? 0);
  }
}

const index = fc.nat({ max: 7 });
const keys = <T extends object>(o: T) => fc.constantFrom(...(Object.keys(o) as (keyof T)[]));
const targets = fc.constantFrom(...TARGETS);
const orderTargets = fc.constantFrom<Target>("a", "b");
const replies: fc.Arbitrary<Reply> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("ok" as const),
      warm: fc.boolean(),
      tone: fc.constantFrom<Tone>("formal", "casual", "curt"),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom<Reply>(
      { kind: "fail" },
      { kind: "throw" },
      { kind: "unparsed" },
      { kind: "malformed" },
    ),
  },
);
const offers = fc.oneof(
  fc
    .tuple(index, keys(OFFERS), keys(NOTE_OFFERS))
    .map(([i, kind, noted]) =>
      offer(i, OFFERS[kind], NOTE_OFFERS[noted], `offer(${kind}|${noted})`),
    ),
  fc
    .tuple(index, fc.integer({ min: 0, max: 5000 }), keys(NOTE_OFFERS))
    .map(([i, total, noted]) =>
      offer(
        i,
        { values: { total }, citations: { total: cite("total") } },
        NOTE_OFFERS[noted],
        `offer(${total}|${noted})`,
      ),
    ),
);
const submits = fc
  .tuple(index, fc.constantFrom("complete" as const, "as_is" as const))
  .map(([i, mode]) => submit(i, mode));
const approvals = fc.tuple(index, fc.boolean()).map(([i, stale]) => approve(i, stale));
const corrections = fc
  .tuple(index, keys(CORRECTIONS), fc.boolean())
  .map(([i, kind, override]) => correct(i, kind, override));
// Promotions are drawn twice as often as the other actions: every population starts at assist,
// and the rules at auto can only be tested once one has been promoted.
const decisions = fc
  .tuple(
    targets,
    fc.constantFrom("promote" as const, "promote" as const, "keep" as const, "demote" as const),
  )
  .map(([target, action]) => decide(target, action));
const modes = fc.constantFrom("complete" as const, "as_is" as const);
const cleanRuns = orderTargets.map((target) =>
  straightRun(target, OFFERS.clean, "clean", "complete"),
);
const straightRuns = fc
  .tuple(orderTargets, keys(DRAFTS), modes)
  .map(([target, kind, mode]) => straightRun(target, DRAFTS[kind], kind, mode));
const straightNotes = fc.tuple(keys(NOTE_OFFERS), modes, replies).map(([kind, mode, reply]) => ({
  ...straightRun(JUDGED, NOTE_OFFERS[kind], kind, mode),
  async run(model: Model, real: Real) {
    real.judge.replies.length = 0;
    real.judge.replies.push(reply);
    await straightRun(JUDGED, NOTE_OFFERS[kind], kind, mode).run(model, real);
    real.judge.replies.length = 0;
  },
  toString: () => `straightNote(${kind}, ${mode}, ${JSON.stringify(reply)})`,
}));
const revisingRuns = fc
  .tuple(replies, replies, fc.constantFrom("clean" as const, "unnamed" as const))
  .map(([first, second, start]) => revisingRun(first, second, start));

// fc.commands draws from each arbitrary equally, so a repeated one is drawn more often. Review
// calls are weighted up because a run reaches review only after several agent calls, and the
// first review call usually closes it. Decisions are weighted up so most sequences reach auto
// early and spend long stretches at each rung.
const commands = [
  targets.map(startRun),
  cleanRuns,
  straightRuns,
  straightNotes,
  revisingRuns,
  offers,
  offers,
  submits,
  submits,
  replies.map(queueReply),
  approvals,
  approvals,
  corrections,
  corrections,
  index.map(reject),
  decisions,
  decisions,
];

describe("the loop under random calls", () => {
  it("never breaks the rules, at either rung, judged or not", async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 60, size: "max" }), async (cmds) => {
        let runs = 0;
        let ticks = 0;
        const ledger = new MemoryLedger();
        const now = () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0, ticks++)).toISOString();
        const judge: Judge = { replies: [], calls: 0 };
        const loop = createLoop({
          ledger,
          contracts: [contract, note],
          now,
          newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
          spotCheckEvery: { toy_order: EVERY, toy_note: EVERY },
          judgment: judgmentSource(judge),
        });
        await fc.asyncModelRun(
          () => ({
            model: { runs: [], rungs: {}, cleanAtAuto: {} },
            real: { loop, ledger, now, judge },
          }),
          cmds,
        );
      }),
      // An approval settles only a clean draft in review, which few sequences reach before
      // another review call closes the run; 300 give every outcome below room to occur.
      { numRuns: 300 },
    );
    // Every outcome the rules guard was reached, so none of them held vacuously.
    for (const [outcome, count] of Object.entries(reached)) {
      expect(count, outcome).toBeGreaterThan(0);
    }
    // 300 sequences take a few seconds alone, and twice that or more beside the rest of the
    // suite; the default five would fail a slow machine on time rather than on the rules.
  }, 60_000);
});
