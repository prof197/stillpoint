import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { hashJson } from "../contract/index.ts";
import {
  MemoryLedger,
  type Rung,
  type StoredDecision,
  type StoredEvent,
  type StoredEventOf,
} from "../ledger/index.ts";
import { type ReviewApi, type RunApi, RunError, type RunErrorCode } from "./api.ts";
import { chainOf } from "./chain.ts";
import { createLoop } from "./loop.ts";
import { currentValidation, foldRun, latestOffer } from "./state.ts";
import { noticeOffer, PART_AMOUNTS, partOffer, TOY_CHAIN, totalOffer } from "./toy-chain.ts";

/**
 * Random agent and reviewer calls on chains of toy runs: parts fan into totals without waiting
 * for settlement, and a notice waits for its total to settle. After every call the ledger is
 * held to the chain rules, read straight from its events rather than from anything the loop
 * reports: a chain never settles in part, a run never settles on a draft a refill left stale,
 * and a run that requires its upstream's settlement never starts before it.
 */

const PART_IDS = ["part-001", "part-002", "part-003"] as const;
const POPULATIONS = ["toy_part@1", "toy_total@1", "toy_notice@1"] as const;

type Kind = "part" | "total" | "notice";

interface ChainRun {
  readonly id: string;
  readonly kind: Kind;
}

interface Model {
  readonly runs: ChainRun[];
  readonly rungs: Record<string, Rung>;
}

interface Real {
  readonly loop: RunApi & ReviewApi;
  readonly ledger: MemoryLedger;
  readonly now: () => string;
}

/** Each outcome the rules guard, counted when reached, so none of them holds vacuously. */
const reached = {
  chainSettled: 0,
  heldThenSettled: 0,
  settledAtAuto: 0,
  refilled: 0,
  refilledResubmitted: 0,
  staleCorrected: 0,
  waitingRefused: 0,
  invalidRefused: 0,
  noticeStarted: 0,
  approvedRest: 0,
  restRefused: 0,
  cascadeRejected: 0,
};

type Outcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; code: string };

/** Whatever a call threw must be a RunError with one of the codes the rules allow there. */
async function attempt<T>(
  promise: Promise<T>,
  allowed: readonly RunErrorCode[],
): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    if (!(error instanceof RunError)) throw error;
    expect(allowed).toContain(error.code);
    return { ok: false, code: error.code };
  }
}

/** The code starting from these upstream runs must give, worked out from their histories. */
async function expectedStart(
  ledger: MemoryLedger,
  ids: readonly string[],
  priorSettlement: boolean,
): Promise<RunErrorCode | undefined> {
  if (new Set(ids).size !== ids.length) return "invalid_upstream";
  let waiting = false;
  for (const id of ids) {
    const state = foldRun(await ledger.events(id));
    if (state === undefined || state.status === "rejected") return "invalid_upstream";
    if (state.settled !== undefined) continue;
    if (state.status === "open") {
      waiting = true;
      continue;
    }
    const offer = latestOffer(state);
    if (offer === undefined) return "invalid_upstream";
    if (currentValidation(state, offer).findings.some((f) => f.severity === "blocker")) {
      return "invalid_upstream";
    }
    if (priorSettlement) waiting = true;
  }
  return waiting ? "upstream_waiting" : undefined;
}

const recent = (model: Model, kind: Kind) =>
  model.runs.filter((run) => run.kind === kind).slice(-4);

/**
 * A recent run by index from the latest, or the latest a refill sent back to its agent: few
 * random picks would land on one before something else closed it.
 */
async function picked(
  model: Model,
  loop: RunApi,
  pick: number | "refilled",
): Promise<ChainRun | undefined> {
  if (pick !== "refilled") return model.runs.at(-1 - (pick % Math.max(model.runs.length, 1)));
  for (const run of [...model.runs].reverse()) {
    const view = await loop.getRun(run.id);
    if (view.reasons.some((reason) => reason.kind === "refilled")) return run;
  }
  return undefined;
}

function command(
  label: string,
  act: (model: Model, real: Real) => Promise<void>,
): fc.AsyncCommand<Model, Real> {
  return {
    check: () => true,
    async run(model, real) {
      await act(model, real);
      await holdsTheChainRules(real);
    },
    toString: () => label,
  };
}

/** A part filled straight through: its looked-up amount, an amount off it (a flag), or zero. */
function partRun(index: number, kind: "right" | "off" | "zero") {
  const partId = PART_IDS[index % PART_IDS.length] ?? "part-001";
  return command(`partRun(${partId}, ${kind})`, async (model, { loop }) => {
    const { runId } = await loop.startRun("toy_part", { partId });
    model.runs.push({ id: runId, kind: "part" });
    await loop.lookup(runId, "get_part", { partId });
    const amount = PART_AMOUNTS[partId] ?? 0;
    await loop.offer(
      runId,
      partOffer(kind === "right" ? amount : kind === "off" ? amount + 50 : 0),
    );
    await loop.submit(runId, "complete");
  });
}

const sumOf = (upstream: readonly { readonly values: Record<string, unknown> }[] | undefined) =>
  (upstream ?? []).reduce((sum, link) => sum + Number(link.values.amount), 0);

/** A total over recent parts, offering their sum or one more, wherever its upstream allows. */
function totalRun(picks: readonly number[], right: boolean) {
  return command(`totalRun(${picks.join(",")}, ${right})`, async (model, { loop, ledger }) => {
    const parts = recent(model, "part");
    if (parts.length === 0) return;
    const ids = picks.map((pick) => (parts[pick % parts.length] as ChainRun).id);
    const expected = await expectedStart(ledger, ids, false);
    const started = await attempt(loop.startRun("toy_total", {}, { upstream: { parts: ids } }), [
      "invalid_upstream",
      "upstream_waiting",
    ]);
    expect(started.ok ? undefined : started.code).toBe(expected);
    if (!started.ok) {
      if (started.code === "upstream_waiting") reached.waitingRefused += 1;
      else reached.invalidRefused += 1;
      return;
    }
    const { runId, upstream } = started.value;
    model.runs.push({ id: runId, kind: "total" });
    await loop.offer(runId, totalOffer(sumOf(upstream) + (right ? 0 : 1), ids.length));
    await loop.submit(runId, "complete");
  });
}

/** A notice of a recent total, which must have settled before the notice can start. */
function noticeRun(pick: number) {
  return command(`noticeRun(${pick})`, async (model, { loop, ledger }) => {
    const totals = recent(model, "total");
    if (totals.length === 0) return;
    const id = (totals[pick % totals.length] as ChainRun).id;
    const expected = await expectedStart(ledger, [id], true);
    const started = await attempt(loop.startRun("toy_notice", {}, { upstream: { summed: id } }), [
      "invalid_upstream",
      "upstream_waiting",
    ]);
    expect(started.ok ? undefined : started.code).toBe(expected);
    if (!started.ok) {
      if (started.code === "upstream_waiting") reached.waitingRefused += 1;
      else reached.invalidRefused += 1;
      return;
    }
    reached.noticeStarted += 1;
    const { runId, upstream } = started.value;
    model.runs.push({ id: runId, kind: "notice" });
    await loop.offer(runId, noticeOffer(`The total is ${String(upstream?.[0]?.values.total)}.`));
    await loop.submit(runId, "complete");
  });
}

/** A run's agent offers again from its input as it stands, right or wrong, and submits. */
function resubmit(pick: number | "refilled", right: boolean) {
  return command(`resubmit(${pick}, ${right})`, async (model, { loop }) => {
    const run = await picked(model, loop, pick);
    if (run === undefined) return;
    const view = await loop.getRun(run.id);
    const stale = view.reasons.some((reason) => reason.kind === "refilled");
    const sent =
      run.kind === "part"
        ? partOffer(right ? 300 : 0)
        : run.kind === "total"
          ? totalOffer(sumOf(view.upstream) + (right ? 0 : 1), view.upstream?.length ?? 1)
          : noticeOffer(right ? `The total is ${String(view.upstream?.[0]?.values.total)}.` : "-");
    const offered = await attempt(loop.offer(run.id, sent), ["run_closed"]);
    if (!offered.ok) {
      expect(view.status).not.toBe("open");
      return;
    }
    await loop.submit(run.id, "complete");
    if (stale) reached.refilledResubmitted += 1;
  });
}

function approve(pick: number | "refilled") {
  return command(`approve(${pick})`, async (model, { loop }) => {
    const run = await picked(model, loop, pick);
    if (run === undefined) return;
    const { offerSeq } = await loop.show(run.id);
    await attempt(loop.approve(run.id, { by: "Reviewer One", offerSeq: offerSeq ?? 1 }), [
      "not_in_review",
      "blocked_draft",
      "stale_approval",
      "invalid_review",
    ]);
  });
}

/** A person's correction of a part's amount, a total or a notice's text, right or wrong. */
function correct(pick: number | "refilled", right: boolean) {
  return command(`correct(${pick}, ${right})`, async (model, { loop }) => {
    const run = await picked(model, loop, pick);
    if (run === undefined) return;
    const view = await loop.getRun(run.id);
    const values =
      run.kind === "part"
        ? { amount: right ? 500 : 0 }
        : run.kind === "total"
          ? { total: sumOf(view.upstream) + (right ? 0 : 1) }
          : { text: right ? `The total is ${String(view.upstream?.[0]?.values.total)}.` : "-" };
    const stale = view.reasons.some((reason) => reason.kind === "refilled");
    const done = await attempt(loop.correct(run.id, { by: "Reviewer Two", values }), [
      "not_in_review",
      "blocked_draft",
      "invalid_review",
    ]);
    if (done.ok && stale) reached.staleCorrected += 1;
  });
}

function reject(pick: number | "refilled") {
  return command(`reject(${pick})`, async (model, { loop, ledger }) => {
    const run = await picked(model, loop, pick);
    if (run === undefined) return;
    const done = await attempt(loop.reject(run.id, { by: "Reviewer One", reason: "Not this." }), [
      "not_in_review",
    ]);
    if (!done.ok) return;
    for (const other of model.runs) {
      if (other.id === run.id) continue;
      const events = await ledger.events(other.id);
      if (events.some((e) => e.type === "reviewed" && e.reason?.includes(run.id))) {
        reached.cascadeRejected += 1;
      }
    }
  });
}

function approveRest(pick: number | "refilled") {
  return command(`approveRest(${pick})`, async (model, { loop }) => {
    const run = await picked(model, loop, pick);
    if (run === undefined) return;
    const done = await attempt(loop.approveRest(run.id, { by: "Reviewer One" }), [
      "invalid_review",
      "not_in_review",
    ]);
    if (done.ok) reached.approvedRest += 1;
    else reached.restRefused += 1;
  });
}

/** A person moves a population to the other rung. */
function toggle(population: string) {
  return command(`toggle(${population})`, async (model, { ledger, now }) => {
    const from = model.rungs[population] ?? "assist";
    const to: Rung = from === "assist" ? "auto" : "assist";
    const content = { population, note: "synthetic" };
    await ledger.decide({
      type: "decided",
      population,
      at: now(),
      by: { kind: "person", name: "reviewer-one" },
      action: to === "auto" ? "promote" : "demote",
      from,
      to,
      reason: "The synthetic readings say so.",
      case: { hash: hashJson(content), content },
    });
    model.rungs[population] = to;
  });
}

function rungAt(decisions: readonly StoredDecision[], at: string): Rung {
  return decisions.filter((d) => Date.parse(d.at) < Date.parse(at)).at(-1)?.to ?? "assist";
}

/** The chain rules, over every run's history as the ledger holds it. */
async function holdsTheChainRules({ ledger }: Real): Promise<void> {
  const starts = await ledger.runs();
  const histories = new Map<string, readonly StoredEvent[]>();
  for (const start of starts) histories.set(start.runId, await ledger.events(start.runId));
  const eventsOf = (id: string) => histories.get(id) ?? [];
  const settledOf = (id: string) =>
    eventsOf(id).find((e): e is StoredEventOf<"settled"> => e.type === "settled");
  const rejectedAt = (id: string) =>
    eventsOf(id).find((e) => e.type === "reviewed" && e.action === "reject")?.at;
  const ms = Date.parse;
  let refills = 0;

  for (const start of starts) {
    const events = eventsOf(start.runId);
    refills += events.filter((e) => e.type === "upstream_changed").length;
    expect(events.filter((e) => e.type === "settled").length).toBeLessThanOrEqual(1);

    // A link that requires settlement starts only from its upstream run's settlement; one that
    // doesn't, only from a run that had submitted with no blocker and hadn't been rejected.
    for (const link of start.upstream ?? []) {
      const settled = settledOf(link.runId);
      if (link.requirePriorSettlement) {
        if (settled === undefined) throw new Error(`${start.runId} started before its upstream`);
        expect(ms(settled.at)).toBeLessThan(ms(start.at));
        expect(link.offerSeq).toBe(settled.offerSeq);
        expect(link.values).toEqual({ total: settled.values.total });
      } else {
        const rejected = rejectedAt(link.runId);
        expect(rejected === undefined || ms(rejected) > ms(start.at)).toBe(true);
        const submitted = eventsOf(link.runId).some(
          (e) => e.type === "submitted" && e.result !== "blocked" && ms(e.at) < ms(start.at),
        );
        expect(submitted).toBe(true);
      }
    }

    const settled = settledOf(start.runId);
    if (settled === undefined) continue;
    const state = foldRun(events.filter((e) => e.seq < settled.seq));
    const offer = state === undefined ? undefined : latestOffer(state);
    const via = events.find((e) => e.seq === settled.via.seq);
    if (state === undefined || offer === undefined || via === undefined) {
      throw new Error(`${start.runId} settled on nothing`);
    }
    expect(settled.offerSeq).toBe(offer.seq);

    // Never on a draft a refill left stale: whatever settled it came after the latest refill.
    if (state.refill !== undefined) expect(via.seq).toBeGreaterThan(state.refill.seq);
    // Never over a blocker or a gap in the draft as it stands, but by a correction's override.
    const validation = currentValidation(state, offer);
    if (
      validation.missing.length > 0 ||
      validation.findings.some((f) => f.severity === "blocker")
    ) {
      expect(
        via.type === "reviewed" && via.action === "correct" && via.override !== undefined,
      ).toBe(true);
    }
    if (via.type === "reviewed") {
      expect(via.offerSeq).toBe(offer.seq);
      expect(via.by.kind).toBe("person");
    } else if (via.type === "submitted") {
      // Without a person only on a clean submit at auto, settled at once or held for its chain.
      const decisions = await ledger.decisions({ population: start.population });
      expect(rungAt(decisions, via.at)).toBe("auto");
      expect(via.offerSeq).toBe(offer.seq);
      expect(via.reasons.every((reason) => reason.kind === "chain")).toBe(true);
      if (via.reasons.length > 0) reached.heldThenSettled += 1;
      else reached.settledAtAuto += 1;
    } else {
      throw new Error(`${start.runId} settled through a ${via.type}`);
    }

    // Never part of a chain: every run of the chain started by then settled in the same append,
    // and each of those settlements names them all, unless it had settled or been rejected
    // before.
    const members = chainOf(
      starts.filter((s) => ms(s.at) <= ms(settled.at)),
      start.runId,
    );
    const together = members.filter((id) => settledOf(id)?.at === settled.at);
    for (const id of members) {
      if (together.includes(id)) continue;
      const earlier = settledOf(id);
      const rejected = rejectedAt(id);
      const out =
        (earlier !== undefined && ms(earlier.at) < ms(settled.at)) ||
        (rejected !== undefined && ms(rejected) <= ms(settled.at));
      expect(out, `${id} was left behind when ${start.runId} settled`).toBe(true);
    }
    if (together.length > 1) {
      expect(settled.chain).toEqual(together);
      reached.chainSettled += 1;
    } else {
      expect(settled.chain).toBeUndefined();
    }
  }
  reached.refilled += refills > 0 ? 1 : 0;
}

const pick = fc.nat({ max: 5 });
const picks = fc.array(fc.nat({ max: 5 }), { minLength: 1, maxLength: 2 });
const partIndex = fc.nat({ max: 2 });
const target = fc.oneof(pick, fc.constant("refilled" as const));

const commands = [
  fc
    .tuple(partIndex, fc.constantFrom("right" as const, "off" as const, "zero" as const))
    .map(([index, kind]) => partRun(index, kind)),
  partIndex.map((index) => partRun(index, "right")),
  fc.tuple(picks, fc.boolean()).map(([p, right]) => totalRun(p, right)),
  picks.map((p) => totalRun(p, true)),
  pick.map(noticeRun),
  fc.tuple(target, fc.boolean()).map(([p, right]) => resubmit(p, right)),
  fc.boolean().map((right) => resubmit("refilled", right)),
  target.map(approve),
  pick.map(approve),
  fc.tuple(target, fc.boolean()).map(([p, right]) => correct(p, right)),
  target.map((p) => correct(p, true)),
  pick.map((p) => correct(p, true)),
  target.map(reject),
  target.map(approveRest),
  pick.map(approveRest),
  fc.constantFrom(...POPULATIONS).map(toggle),
  fc.constantFrom(...POPULATIONS).map(toggle),
];

describe("chains under random calls", () => {
  it("never settles part of a chain, a stale draft or a run before its upstream", async () => {
    await fc.assert(
      fc.asyncProperty(fc.commands(commands, { maxCommands: 60, size: "max" }), async (cmds) => {
        let runs = 0;
        let ticks = 0;
        const ledger = new MemoryLedger();
        const now = () => new Date(Date.UTC(2026, 2, 1, 9, 0, 0, ticks++)).toISOString();
        const loop = createLoop({
          ledger,
          contracts: [...TOY_CHAIN],
          now,
          newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
        });
        await fc.asyncModelRun(
          () => ({ model: { runs: [], rungs: {} }, real: { loop, ledger, now } }),
          cmds,
        );
      }),
      { numRuns: 200 },
    );
    for (const [outcome, count] of Object.entries(reached)) {
      expect(count, outcome).toBeGreaterThan(0);
    }
  }, 60_000);
});
