import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { MemoryLedger, type StoredEvent, type StoredEventOf } from "../ledger/index.ts";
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
 * Random sequences of agent and reviewer calls against a loop over a memory ledger. After every
 * call, the run's history is held to the five rules, read straight from the ledger rather than
 * from anything the loop reports, and the loop's own status is held to the model's.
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
const cite = (at: string) => [{ source: "get_order-1", at }];

const OFFERS = {
  clean: { values: ORDER, citations: { customer: cite("customer"), total: cite("total") } },
  blocked: { values: { total: 1234 }, citations: { total: cite("total") } },
  // A derived value with no citation draws a flag and nothing else.
  flagged: { values: { total: ORDER.total }, citations: {} },
  incomplete: { values: { customer: ORDER.customer }, citations: { customer: cite("customer") } },
} satisfies Record<string, OfferInput>;

const CORRECTIONS = {
  fix: { values: { total: ORDER.total }, citations: { total: cite("total") } },
  break: { values: { total: 1 }, citations: { total: cite("total") } },
  nothing: { values: {}, citations: {} },
};

interface Model {
  readonly runs: { readonly id: string; status: RunStatus }[];
}

interface Real {
  readonly loop: RunApi & ReviewApi;
  readonly ledger: MemoryLedger;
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
};

async function refusal(promise: Promise<unknown>, code: RunErrorCode): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(RunError);
  expect((error as RunError).code).toBe(code);
}

type Act = (real: Real, runId: string, status: RunStatus) => Promise<RunStatus>;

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
      run.status = await act(real, run.id, run.status);
      await holdsTheRules(model, real);
    },
    toString: () => `${label}@${index}`,
  };
}

const startRun: fc.AsyncCommand<Model, Real> = {
  // Keeps a few runs in play at once, so calls on one run interleave with calls on another.
  check: (model) =>
    model.runs.filter((run) => run.status === "open" || run.status === "review").length < 3,
  async run(model, real) {
    const { runId } = await real.loop.startRun("toy_order", { orderId: "order-001" });
    await real.loop.lookup(runId, "get_order", { orderId: "order-001" });
    model.runs.push({ id: runId, status: "open" });
    await holdsTheRules(model, real);
  },
  toString: () => "startRun",
};

function offer(index: number, offer: OfferInput, label: string) {
  return onRun(label, index, async ({ loop }, runId, status) => {
    if (status !== "open") {
      await refusal(loop.offer(runId, offer), "run_closed");
      return status;
    }
    await loop.offer(runId, offer);
    return "open";
  });
}

function submit(index: number, mode: "complete" | "as_is") {
  return onRun(`submit(${mode})`, index, async ({ loop }, runId, status) => {
    if (status !== "open") {
      await refusal(loop.submit(runId, mode), "run_closed");
      return status;
    }
    const result = await loop.submit(runId, mode);
    expect(result.blockedSubmits).toBeLessThanOrEqual(LIMIT);
    if (result.reasons.some((reason) => reason.kind === "exhausted")) reached.exhausted += 1;
    return result.result === "blocked" ? "open" : result.result;
  });
}

function approve(index: number, stale: boolean) {
  return onRun(
    `approve(${stale ? "stale" : "current"})`,
    index,
    async ({ loop }, runId, status) => {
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
  return onRun(label, index, async ({ loop, ledger }, runId, status) => {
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
  return onRun("reject", index, async ({ loop }, runId, status) => {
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

function stands(offer: StoredEventOf<"offer_made">): boolean {
  const { findings, missing } = offer.validation;
  return missing.length > 0 || findings.some((finding) => finding.severity === "blocker");
}

/** The five rules, over every run's history as the ledger holds it. */
async function holdsTheRules(model: Model, { loop, ledger }: Real): Promise<void> {
  for (const run of model.runs) {
    const events = await ledger.events(run.id);
    const at = (seq: number) => events.find((e) => e.seq === seq);
    const start = events[0];
    if (start?.type !== "run_started") throw new Error(`${run.id} has no start`);

    // 1. A run never settles twice.
    const settlements = events.filter((e) => e.type === "settled");
    expect(settlements.length).toBeLessThanOrEqual(1);

    for (const settled of settlements) {
      const offer = at(settled.offerSeq);
      const via = at(settled.via.seq);
      if (offer?.type !== "offer_made") throw new Error("A settlement names no offer");
      if (via?.type !== "reviewed")
        throw new Error("A settlement at assist came through no review");

      // 2. Never over a blocker or a gap, unless a person's correction recorded an override.
      if (stands(offer)) {
        expect(via).toMatchObject({ action: "correct", offerSeq: offer.seq });
        expect(via.override?.reason).toEqual(expect.any(String));
      }

      // 3. Never a newer offer on an older approval: the review and the settlement both name
      // the latest offer made before the review.
      const latestBefore = events.filter((e) => isOffer(e) && e.seq < via.seq).at(-1);
      expect(via.offerSeq).toBe(latestBefore?.seq);
      expect(settled.offerSeq).toBe(latestBefore?.seq);

      // 4. Never at assist without a person: every population here is at assist.
      expect(await ledger.rungOf(start.population)).toBe("assist");
      expect(settled.via.type).toBe("reviewed");
      expect(via.by.kind).toBe("person");
      expect(settled.by).toEqual(via.by);
    }

    // 5. Never past the blocked-submit limit: the submit that reaches it suspends the run, and
    // nothing is submitted after.
    const submits = events.filter((e): e is StoredEventOf<"submitted"> => e.type === "submitted");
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
}

const index = fc.nat({ max: 7 });
const keys = <T extends object>(o: T) => fc.constantFrom(...(Object.keys(o) as (keyof T)[]));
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

// fc.commands draws from each arbitrary equally, so a repeated one is drawn more often. Review
// calls are weighted up because a run reaches review only after several agent calls, and the
// first review call usually closes it.
const commands = [
  fc.constant(startRun),
  offers,
  offers,
  submits,
  submits,
  approvals,
  approvals,
  corrections,
  corrections,
  index.map(reject),
];

describe("the loop under random calls", () => {
  it("never breaks the five rules", async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 60, size: "max" }), async (cmds) => {
        let runs = 0;
        let ticks = 0;
        const ledger = new MemoryLedger();
        const loop = createLoop({
          ledger,
          contracts: [contract],
          now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0, ticks++)).toISOString(),
          newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
        });
        await fc.asyncModelRun(() => ({ model: { runs: [] }, real: { loop, ledger } }), cmds);
      }),
      // An approval settles only a clean draft in review, which few sequences reach before
      // another review call closes the run; 300 give every outcome below room to occur.
      { numRuns: 300 },
    );
    // Every outcome the rules guard was reached, so none of them held vacuously.
    for (const [outcome, count] of Object.entries(reached)) {
      expect(count, outcome).toBeGreaterThan(0);
    }
  });
});
