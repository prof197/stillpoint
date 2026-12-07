import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, hashJson, lookup } from "../contract/index.ts";
import {
  MemoryLedger,
  type Rung,
  type StoredDecision,
  type StoredEvent,
  type StoredEventOf,
} from "../ledger/index.ts";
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
 * Random sequences of agent and reviewer calls, and of a person's decisions on rungs, against a
 * loop over a memory ledger. After every call, each run's history and each population's rung
 * and spot checks are held to the rules, read straight from the ledger rather than from
 * anything the loop reports, and the loop's own status is held to the model's.
 */

const ORDER = { customer: "Customer 1", total: 3000 };

const contract = defineContract({
  name: "toy_order",
  version: 1,
  source: import.meta.url,
  description: "The customer and total of one order.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [
    lookup({
      name: "get_order",
      description: "One order by id.",
      input: z.object({ orderId: z.string().min(1) }),
      output: z.object({ customer: z.string(), total: z.number().int() }),
      run: () => ORDER,
    }),
  ],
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

const LIMIT = 3;
// Small, so sequences of 60 calls reach the Nth clean run at auto, and the clean runs after
// it, often enough to catch a count that drifts; the unit tests hold the default of 20.
const EVERY = 2;
// Two populations, so a count that strays across them is caught.
const LABELS = ["a", "b"] as const;
type Label = (typeof LABELS)[number];
const populationOf = (label: Label) => `toy_order@1 label=${label}`;
const cite = (at: string) => [{ source: "get_order-1", at }];

const OFFERS = {
  clean: { values: ORDER, citations: { customer: cite("customer"), total: cite("total") } },
  blocked: { values: { total: 1234 }, citations: { total: cite("total") } },
  // A derived value with no citation draws a flag and nothing else.
  flagged: { values: { total: ORDER.total }, citations: {} },
  incomplete: { values: { customer: ORDER.customer }, citations: { customer: cite("customer") } },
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

interface ModelRun {
  readonly id: string;
  readonly population: string;
  status: RunStatus;
}

interface Model {
  readonly runs: ModelRun[];
  /** Each population's rung, as the person's decisions left it; absent is assist. */
  readonly rungs: Record<string, Rung>;
  /** Each population's clean submits at auto so far. */
  readonly cleanAtAuto: Record<string, number>;
}

interface Real {
  readonly loop: RunApi & ReviewApi;
  readonly ledger: MemoryLedger;
  /** The loop's clock, which decisions share, so the ledger orders them among the events. */
  readonly now: () => string;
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

async function started(real: Real, model: Model, label: Label): Promise<ModelRun> {
  const { runId } = await real.loop.startRun("toy_order", { orderId: "order-001" }, { label });
  await real.loop.lookup(runId, "get_order", { orderId: "order-001" });
  const run: ModelRun = { id: runId, population: populationOf(label), status: "open" };
  model.runs.push(run);
  return run;
}

function startRun(label: Label): fc.AsyncCommand<Model, Real> {
  return {
    check: roomForARun,
    async run(model, real) {
      await started(real, model, label);
      await holdsTheRules(model, real);
    },
    toString: () => `startRun(${label})`,
  };
}

/**
 * An agent that does its run straight through: starts it, makes one offer and submits. A spot
 * check needs N clean runs at auto in one population, and each rule at auto needs its kind of
 * submit made while the population is there; scattered calls on several runs reach both too
 * rarely to test.
 */
function straightRun(
  label: Label,
  kind: keyof typeof DRAFTS,
  mode: "complete" | "as_is",
): fc.AsyncCommand<Model, Real> {
  return {
    check: roomForARun,
    async run(model, real) {
      const run = await started(real, model, label);
      await real.loop.offer(run.id, DRAFTS[kind]);
      run.status = await submitOpen(real, run, model, mode);
      await holdsTheRules(model, real);
    },
    toString: () => `straightRun(${label}, ${kind}, ${mode})`,
  };
}

const MOVES = { promote: "auto", demote: "assist" } as const;

/**
 * A person's decision on a population's rung, made from the rung the model says it's at; a
 * stale `from` would be refused by the ledger and fail the run.
 */
function decide(label: Label, action: "promote" | "keep" | "demote"): fc.AsyncCommand<Model, Real> {
  const population = populationOf(label);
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
    toString: () => `${action}(${label})`,
  };
}

function offer(index: number, offer: OfferInput, label: string) {
  return onRun(label, index, async ({ loop }, { id: runId, status }) => {
    if (status !== "open") {
      await refusal(loop.offer(runId, offer), "run_closed");
      return status;
    }
    await loop.offer(runId, offer);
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

/** Submits an open run and holds the result to the model's rung and clean-run count. */
async function submitOpen(
  { loop }: Real,
  { id: runId, population }: ModelRun,
  model: Model,
  mode: "complete" | "as_is",
): Promise<RunStatus> {
  const rung = rungIn(model, population);
  const latest = (await loop.show(runId)).history.filter(isOffer).at(-1);
  const clean = mode === "complete" && latest !== undefined && isClean(latest);

  const result = await loop.submit(runId, mode);
  expect(result.blockedSubmits).toBeLessThanOrEqual(LIMIT);
  const kinds = result.reasons.map((reason) => reason.kind);
  if (kinds.includes("exhausted")) reached.exhausted += 1;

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
    }
  } else {
    // At assist, or on anything flagged, blocked, as is or exhausted, nothing settles by
    // itself, and nothing is a spot check.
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
    }
  }
  return result.result === "blocked" ? "open" : result.result;
}

function approve(index: number, stale: boolean) {
  return onRun(
    `approve(${stale ? "stale" : "current"})`,
    index,
    async ({ loop }, { id: runId, status }) => {
      const detail = await loop.show(runId);
      const offers = detail.history.filter(isOffer);
      const latest = offers.at(-1);
      const flags = (latest?.validation.findings ?? []).filter((f) => f.severity === "flag");
      const verdicts = flags.map(({ checkId, path }) => ({
        checkId,
        path,
        verdict: "right" as const,
      }));
      // A stale approval names an earlier offer when there is one, and any other seq otherwise.
      const seq = stale ? (offers.at(-2)?.seq ?? (latest?.seq ?? 2) - 1) : (latest?.seq ?? 1);
      const approval = loop.approve(runId, { by: "Reviewer One", offerSeq: seq, verdicts });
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
      return "settled";
    },
  );
}

function correct(index: number, kind: keyof typeof CORRECTIONS, override: boolean) {
  const label = `correct(${kind}${override ? ", override" : ""})`;
  return onRun(label, index, async ({ loop, ledger }, { id: runId, status }) => {
    const correction = loop.correct(runId, {
      by: "Reviewer Two",
      ...CORRECTIONS[kind],
      ...(override ? { override: { reason: "The order system is behind." } } : {}),
    });
    if (status !== "review") {
      await refusal(correction, "not_in_review");
      return status;
    }
    const result = await correction;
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

function stands(offer: StoredEventOf<"offer_made">): boolean {
  const { findings, missing } = offer.validation;
  return missing.length > 0 || findings.some((finding) => finding.severity === "blocker");
}

/** Nothing for a person to see: no blocker, no flag, no gap. */
function isClean(offer: StoredEventOf<"offer_made">): boolean {
  const { findings, missing } = offer.validation;
  return missing.length === 0 && findings.every((finding) => finding.severity === "info");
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
    const at = (seq: number) => events.find((e) => e.seq === seq);
    const start = events[0];
    if (start?.type !== "run_started") throw new Error(`${run.id} has no start`);
    const decisions = await ledger.decisions({ population: start.population });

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

      if (via?.type === "submitted") {
        // 4. Never by itself at assist, nor over anything a person should see: a run settles
        // with no person only on a clean draft submitted complete at auto, with no reason given.
        expect(rungAt(decisions, via.at)).toBe("auto");
        expect(via).toMatchObject({
          mode: "complete",
          result: "settled",
          reasons: [],
          offerSeq: offer.seq,
        });
        expect(isClean(offer)).toBe(true);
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
    const submits = events.filter(isSubmit);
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

    expect((await loop.getRun(run.id)).status).toBe(run.status);
  }

  for (const label of LABELS) {
    const population = populationOf(label);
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
    // check; no other submit is a spot check or settles by itself.
    const submits: { submitted: StoredEventOf<"submitted">; offer: StoredEvent | undefined }[] = [];
    for (const start of await ledger.runs({ population })) {
      const events = await ledger.events(start.runId);
      for (const submitted of events.filter(isSubmit)) {
        submits.push({ submitted, offer: events.find((e) => e.seq === submitted.offerSeq) });
      }
    }
    submits.sort((x, y) => Date.parse(x.submitted.at) - Date.parse(y.submitted.at));
    let clean = 0;
    for (const { submitted, offer } of submits) {
      const kinds = submitted.reasons.map((reason) => reason.kind);
      const atAuto = rungAt(decisions, submitted.at) === "auto";
      if (
        !(atAuto && submitted.mode === "complete" && offer?.type === "offer_made" && isClean(offer))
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
const labels = fc.constantFrom(...LABELS);
const offers = fc.oneof(
  fc.tuple(index, keys(OFFERS)).map(([i, kind]) => offer(i, OFFERS[kind], `offer(${kind})`)),
  fc
    .tuple(index, fc.integer({ min: 0, max: 5000 }))
    .map(([i, total]) =>
      offer(i, { values: { total }, citations: { total: cite("total") } }, `offer(${total})`),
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
    labels,
    fc.constantFrom("promote" as const, "promote" as const, "keep" as const, "demote" as const),
  )
  .map(([label, action]) => decide(label, action));
const modes = fc.constantFrom("complete" as const, "as_is" as const);
const cleanRuns = labels.map((label) => straightRun(label, "clean", "complete"));
const straightRuns = fc
  .tuple(labels, keys(DRAFTS), modes)
  .map(([label, kind, mode]) => straightRun(label, kind, mode));

// fc.commands draws from each arbitrary equally, so a repeated one is drawn more often. Review
// calls are weighted up because a run reaches review only after several agent calls, and the
// first review call usually closes it. Decisions are weighted up so most sequences reach auto
// early and spend long stretches at each rung.
const commands = [
  labels.map(startRun),
  cleanRuns,
  straightRuns,
  offers,
  offers,
  submits,
  submits,
  approvals,
  approvals,
  corrections,
  corrections,
  index.map(reject),
  decisions,
  decisions,
];

describe("the loop under random calls", () => {
  it("never breaks the rules, at either rung", async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 60, size: "max" }), async (cmds) => {
        let runs = 0;
        let ticks = 0;
        const ledger = new MemoryLedger();
        const now = () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0, ticks++)).toISOString();
        const loop = createLoop({
          ledger,
          contracts: [contract],
          now,
          newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
          spotCheckEvery: { toy_order: EVERY },
        });
        await fc.asyncModelRun(
          () => ({ model: { runs: [], rungs: {}, cleanAtAuto: {} }, real: { loop, ledger, now } }),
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
