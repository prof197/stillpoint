import { describe, expect, it } from "vitest";
import { MemoryLedger, type StoredEvent, type StoredEventOf } from "../ledger/index.ts";
import { RunError, type RunErrorCode } from "./api.ts";
import { createLoop } from "./loop.ts";
import { noticeOffer, partOffer, setRung, TOY_CHAIN, totalOffer } from "./toy-chain.ts";

const PARTS = "toy_part@1";
const TOTALS = "toy_total@1";

function setup(ledger = new MemoryLedger()) {
  let runs = 0;
  let ticks = 0;
  const loop = createLoop({
    ledger,
    contracts: [...TOY_CHAIN],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  return { ledger, loop };
}

type Loop = ReturnType<typeof setup>["loop"];

async function rejection(promise: Promise<unknown>): Promise<RunErrorCode> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RunError)) throw new Error(`Expected a RunError, got ${String(error)}`);
  return error.code;
}

/** A part run filled with `amount` and submitted; its id. */
async function filledPart(loop: Loop, partId: string, amount: number): Promise<string> {
  const { runId } = await loop.startRun("toy_part", { partId });
  await loop.lookup(runId, "get_part", { partId });
  await loop.offer(runId, partOffer(amount));
  await loop.submit(runId, "complete");
  return runId;
}

/** A total over the parts named, offered their sum and submitted; its id. */
async function filledTotal(loop: Loop, parts: string[], value: number): Promise<string> {
  const { runId } = await loop.startRun("toy_total", {}, { upstream: { parts } });
  await loop.offer(runId, totalOffer(value, parts.length));
  await loop.submit(runId, "complete");
  return runId;
}

const of = <T extends StoredEvent["type"]>(events: readonly StoredEvent[], type: T) =>
  events.filter((e): e is StoredEventOf<T> => e.type === type);

async function settlements(ledger: MemoryLedger, ids: readonly string[]) {
  const found: StoredEventOf<"settled">[] = [];
  for (const id of ids) found.push(...of(await ledger.events(id), "settled"));
  return found;
}

describe("starting a run from upstream runs", () => {
  it("fills the input from each run's values, records each as a source, and returns them", async () => {
    const { loop, ledger } = setup();
    const a = await filledPart(loop, "part-001", 300);
    const b = await filledPart(loop, "part-002", 450);
    const started = await loop.startRun(
      "toy_total",
      { label: "q1" },
      { upstream: { parts: [a, b] } },
    );
    expect(started.upstream).toEqual([
      { dependency: "parts", runId: a, sourceId: "upstream-parts-1", values: { amount: 300 } },
      { dependency: "parts", runId: b, sourceId: "upstream-parts-2", values: { amount: 450 } },
    ]);
    const [start] = await ledger.events(started.runId);
    expect(start).toMatchObject({
      input: { label: "q1", parts: [{ amount: 300 }, { amount: 450 }] },
      upstream: [
        { dependency: "parts", runId: a, offerSeq: 3, requirePriorSettlement: false },
        { dependency: "parts", runId: b, offerSeq: 3, requirePriorSettlement: false },
      ],
    });
    const offered = await loop.offer(started.runId, totalOffer(750, 2));
    expect(offered.findings).toEqual([]);
  });

  it("refuses runs that can never fill it, and says to wait for one that can't yet", async () => {
    const { loop } = setup();
    const a = await filledPart(loop, "part-001", 300);
    const { runId: open } = await loop.startRun("toy_part", { partId: "part-002" });
    const blocked = await filledPart(loop, "part-002", 0);
    const start = (upstream: Record<string, string | string[]>, input: object = {}) =>
      rejection(loop.startRun("toy_total", input, { upstream }));
    expect(await start({ parts: ["run-404"] })).toBe("invalid_upstream");
    expect(await start({})).toBe("invalid_upstream");
    expect(await start({ parts: [a], extra: [a] })).toBe("invalid_upstream");
    expect(await start({ parts: [a, a] })).toBe("invalid_upstream");
    expect(await start({ parts: [a] }, { parts: [{ amount: 1 }] })).toBe("invalid_input");
    expect(await start({ parts: [open] })).toBe("upstream_waiting");
    // A blocked submit leaves the run open for its agent: it may yet qualify.
    expect(await start({ parts: [blocked] })).toBe("upstream_waiting");
    expect(
      await rejection(
        loop.startRun("toy_part", { partId: "part-001" }, { upstream: { parts: a } }),
      ),
    ).toBe("invalid_upstream");
    const total = await filledTotal(loop, [a], 300);
    expect(await rejection(loop.startRun("toy_notice", {}, { upstream: { summed: [a] } }))).toBe(
      "invalid_upstream",
    );
    expect(
      await rejection(loop.startRun("toy_notice", {}, { upstream: { summed: [total, total] } })),
    ).toBe("invalid_upstream");
    await loop.reject(a, { by: "reviewer-one", reason: "Wrong part." });
    expect(await start({ parts: [a] })).toBe("invalid_upstream");
    // One run that never will outweighs one that can't yet, whichever is named first.
    expect(await start({ parts: [open, a] })).toBe("invalid_upstream");
  });

  it("refuses an upstream run exhausted with a blocker standing", async () => {
    const { loop } = setup();
    const { runId } = await loop.startRun("toy_part", { partId: "part-001" });
    await loop.lookup(runId, "get_part", { partId: "part-001" });
    await loop.offer(runId, partOffer(0));
    for (let i = 0; i < 3; i++) await loop.submit(runId, "complete");
    expect((await loop.getRun(runId)).status).toBe("review");
    expect(await rejection(loop.startRun("toy_total", {}, { upstream: { parts: [runId] } }))).toBe(
      "invalid_upstream",
    );
  });

  it("waits for a run a dependency must see settled, and starts from its settlement after", async () => {
    const { loop, ledger } = setup();
    const a = await filledPart(loop, "part-001", 300);
    const total = await filledTotal(loop, [a], 300);
    const start = () => loop.startRun("toy_notice", {}, { upstream: { summed: total } });
    expect(await rejection(start())).toBe("upstream_waiting");
    await loop.approveRest(total, { by: "reviewer-one" });
    const started = await start();
    expect(started.upstream).toEqual([
      { dependency: "summed", runId: total, sourceId: "upstream-summed-1", values: { total: 300 } },
    ]);
    const [startEvent] = await ledger.events(started.runId);
    expect(startEvent).toMatchObject({ upstream: [{ requirePriorSettlement: true, offerSeq: 2 }] });
    // A link that waited for settlement joins no chain.
    expect((await loop.getRun(started.runId)).chain).toBeUndefined();
  });
});

describe("a chain at assist", () => {
  async function chainInReview() {
    const ctx = setup();
    const a = await filledPart(ctx.loop, "part-001", 300);
    const b = await filledPart(ctx.loop, "part-002", 400);
    const total = await filledTotal(ctx.loop, [a, b], 700);
    return { ...ctx, a, b, total };
  }

  it("is reviewed as one, and settles together once every run is decided", async () => {
    const { loop, ledger, a, b, total } = await chainInReview();
    const view = await loop.getRun(total);
    expect(view.chain).toEqual([a, b, total]);
    expect(view.chainWaits?.map((w) => [w.runId, w.on])).toEqual([
      [a, "decision"],
      [b, "decision"],
      [total, "decision"],
    ]);
    const first = await loop.approve(a, { by: "reviewer-one", offerSeq: 3 });
    expect(first).toMatchObject({ status: "review" });
    expect(first.chainWaits?.map((w) => w.runId)).toEqual([b, total]);
    expect(await settlements(ledger, [a, b, total])).toEqual([]);
    // A second approval of the same draft adds nothing.
    expect(await rejection(loop.approve(a, { by: "reviewer-one", offerSeq: 3 }))).toBe(
      "invalid_review",
    );
    await loop.approve(b, { by: "reviewer-one", offerSeq: 3 });
    const last = await loop.approve(total, { by: "reviewer-one", offerSeq: 2 });
    expect(last).toMatchObject({ status: "settled", values: { total: 700 } });
    const settled = await settlements(ledger, [a, b, total]);
    expect(settled.map((s) => s.chain)).toEqual([
      [a, b, total],
      [a, b, total],
      [a, b, total],
    ]);
    expect(new Set(settled.map((s) => s.at)).size).toBe(1);
    expect(settled.every((s) => s.via.type === "reviewed")).toBe(true);
  });

  it("refills the run downstream of a correction, sends it back to its agent, and settles after", async () => {
    const { loop, ledger, a, b, total } = await chainInReview();
    await loop.approve(total, { by: "reviewer-one", offerSeq: 2 });
    const corrected = await loop.correct(b, {
      by: "reviewer-one",
      values: { amount: 450 },
      citations: { amount: [{ source: "get_part-1" }] },
    });
    expect(corrected.status).toBe("review");
    const refill = of(await ledger.events(total), "upstream_changed");
    expect(refill).toHaveLength(1);
    expect(refill[0]).toMatchObject({
      by: { kind: "person", name: "reviewer-one" },
      input: { parts: [{ amount: 300 }, { amount: 450 }] },
      upstream: [
        { runId: a, values: { amount: 300 } },
        { runId: b, offerSeq: 5, values: { amount: 450 } },
      ],
      revalidated: { offerSeq: 2, validation: { outcome: "invalid" } },
    });
    const view = await loop.getRun(total);
    expect(view.status).toBe("open");
    expect(view.reasons).toEqual([
      expect.objectContaining({ kind: "refilled", runs: [b], fields: ["amount"] }),
    ]);
    expect(view.reasons[0]?.message).toMatch(/corrected amount in upstream run run-002/);
    expect(view.input).toEqual({ parts: [{ amount: 300 }, { amount: 450 }] });
    // It stays in the review queue, open, so a person sees what the chain waits on.
    expect((await loop.waiting()).map((w) => [w.runId, w.status])).toEqual([
      [a, "review"],
      [b, "review"],
      [total, "open"],
    ]);
    // The approval no longer covers it, and its stale draft can't be approved.
    expect(await rejection(loop.approve(total, { by: "reviewer-one", offerSeq: 2 }))).toBe(
      "not_in_review",
    );
    // Approve-the-rest approves the clean run a and leaves the total with its agent.
    const first = await loop.approveRest(a, { by: "reviewer-one" });
    expect(first).toMatchObject({ status: "review", approved: [a] });
    expect(first.undecided).toEqual([
      { runId: total, reason: expect.stringMatching(/^went back to its agent after a correction/) },
    ]);
    expect(of(await ledger.events(total), "reviewed")).toHaveLength(1);
    // Its agent offers again; at assist that waits for a person, and approve-the-rest ends it.
    await loop.offer(total, totalOffer(750, 2));
    expect((await loop.submit(total, "complete")).result).toBe("review");
    const rest = await loop.approveRest(a, { by: "reviewer-one" });
    expect(rest).toMatchObject({ status: "settled", approved: [total] });
    expect(rest.undecided).toBeUndefined();
    const settled = await settlements(ledger, [a, b, total]);
    expect(settled.map((s) => [s.runId, s.values])).toEqual([
      [a, { amount: 300, memo: "synthetic" }],
      [b, { amount: 450, memo: "synthetic" }],
      [total, { total: 750 }],
    ]);
  });

  it("takes a person's correction of the refilled run in its agent's place", async () => {
    const { loop, ledger, a, b, total } = await chainInReview();
    await loop.correct(a, { by: "reviewer-one", values: { amount: 350 } });
    const fixed = await loop.correct(total, { by: "reviewer-one", values: { total: 750 } });
    expect(fixed).toMatchObject({ status: "review", blockers: [] });
    expect(fixed.chainWaits?.map((w) => [w.runId, w.on])).toEqual([[b, "decision"]]);
    await loop.approve(b, { by: "reviewer-one", offerSeq: 3 });
    expect((await settlements(ledger, [a, b, total])).map((s) => s.values)).toEqual([
      { amount: 350, memo: "synthetic" },
      { amount: 400, memo: "synthetic" },
      { total: 750 },
    ]);
  });

  it("refills nothing for a correction to a field no run downstream reads", async () => {
    const { loop, ledger, a, total } = await chainInReview();
    await loop.correct(a, { by: "reviewer-one", values: { memo: "corrected" } });
    expect(of(await ledger.events(total), "upstream_changed")).toEqual([]);
    expect((await loop.getRun(total)).status).toBe("review");
  });

  it("approves the clean runs and leaves a flagged one for its verdicts", async () => {
    const { loop, ledger } = setup();
    const clean = await filledPart(loop, "part-001", 300);
    const flagged = await filledPart(loop, "part-002", 450);
    const total = await filledTotal(loop, [clean, flagged], 750);
    const rest = await loop.approveRest(total, { by: "reviewer-one" });
    expect(rest).toMatchObject({ status: "review", approved: [clean, total] });
    expect(rest.undecided).toEqual([
      {
        runId: flagged,
        reason:
          "has a flag to give a verdict on (amount_matches_part at amount): approve it with its verdicts",
      },
    ]);
    expect(of(await ledger.events(flagged), "reviewed")).toEqual([]);
    expect(await settlements(ledger, [clean, flagged, total])).toEqual([]);
    // Its own approval, with the flag's verdict, settles the chain.
    const last = await loop.approve(flagged, {
      by: "reviewer-one",
      offerSeq: 3,
      verdicts: [{ checkId: "amount_matches_part", path: ["amount"], verdict: "right" }],
    });
    expect(last).toMatchObject({ status: "settled" });
    expect((await settlements(ledger, [clean, flagged, total])).map((s) => s.chain)).toEqual([
      [clean, flagged, total],
      [clean, flagged, total],
      [clean, flagged, total],
    ]);
  });

  it("refuses approve-the-rest when no run is clean, and records nothing", async () => {
    const { loop, ledger } = setup();
    const flagged = await filledPart(loop, "part-002", 450);
    const total = await filledTotal(loop, [flagged], 1);
    await expect(loop.approveRest(total, { by: "reviewer-one" })).rejects.toThrow(
      /run-002 is open: wait for its agent to submit/,
    );
    // Exhausted, it waits for a person with its blocker standing.
    await loop.submit(total, "complete");
    await loop.submit(total, "complete");
    const before = (await ledger.events(total)).length;
    await expect(loop.approveRest(total, { by: "reviewer-one" })).rejects.toThrow(
      /^run-001 has a flag to give a verdict on \(amount_matches_part at amount\): approve it with its verdicts\nrun-002 has a blocker or a missing field: correct it$/,
    );
    expect((await ledger.events(total)).length).toBe(before);
    expect(of(await ledger.events(flagged), "reviewed")).toEqual([]);
  });

  it("rejects the runs downstream of a rejected run, and settles the rest without them", async () => {
    const { loop, ledger, a, b, total } = await chainInReview();
    await loop.approve(b, { by: "reviewer-one", offerSeq: 3 });
    await loop.reject(a, { by: "reviewer-one", reason: "Wrong part." });
    expect((await loop.getRun(total)).status).toBe("rejected");
    const [cascade] = of(await ledger.events(total), "reviewed");
    expect(cascade).toMatchObject({ action: "reject", reason: expect.stringMatching(/run-001/) });
    const settled = await settlements(ledger, [a, b, total]);
    expect(settled.map((s) => [s.runId, s.chain])).toEqual([[b, undefined]]);
  });
});

describe("a chain at auto", () => {
  it("settles a clean chain unread", async () => {
    const { loop, ledger } = setup();
    await setRung(ledger, PARTS, "auto");
    await setRung(ledger, TOTALS, "auto");
    const a = await filledPart(loop, "part-001", 300);
    const b = await filledPart(loop, "part-003", 1000);
    const total = await filledTotal(loop, [a, b], 1300);
    expect((await loop.getRun(total)).status).toBe("settled");
    const settled = await settlements(ledger, [a, b, total]);
    expect(settled.map((s) => [s.runId, s.via.type, s.by.kind])).toEqual([
      [a, "submitted", "agent"],
      [b, "submitted", "agent"],
      [total, "submitted", "agent"],
    ]);
  });

  it("holds a clean run for its chain, and settles it on its own submit with the chain", async () => {
    const { loop, ledger } = setup();
    await setRung(ledger, TOTALS, "auto");
    const a = await filledPart(loop, "part-001", 300);
    const total = await filledTotal(loop, [a], 300);
    const view = await loop.getRun(total);
    expect(view.status).toBe("review");
    expect(view.reasons).toEqual([expect.objectContaining({ kind: "chain", runs: [a] })]);
    // It needs no decision of its own: approving the part settles both.
    expect(await loop.approve(a, { by: "reviewer-one", offerSeq: 3 })).toMatchObject({
      status: "settled",
    });
    const settled = await settlements(ledger, [a, total]);
    expect(settled.map((s) => [s.runId, s.via.type, s.chain])).toEqual([
      [a, "reviewed", [a, total]],
      [total, "submitted", [a, total]],
    ]);
  });

  it("settles a refilled run's chain on its new clean submit once every other run is decided", async () => {
    const { loop, ledger } = setup();
    await setRung(ledger, TOTALS, "auto");
    const a = await filledPart(loop, "part-001", 300);
    const total = await filledTotal(loop, [a], 300);
    await loop.correct(a, { by: "reviewer-one", values: { amount: 500 } });
    expect((await loop.getRun(total)).status).toBe("open");
    await loop.offer(total, totalOffer(500, 1));
    expect(await loop.submit(total, "complete")).toMatchObject({ result: "settled" });
    expect((await settlements(ledger, [a, total])).map((s) => s.chain)).toEqual([
      [a, total],
      [a, total],
    ]);
  });

  it("starts a run that waits for settlement from a total settled at auto, at once", async () => {
    const { loop, ledger } = setup();
    await setRung(ledger, PARTS, "auto");
    await setRung(ledger, TOTALS, "auto");
    const a = await filledPart(loop, "part-001", 300);
    const total = await filledTotal(loop, [a], 300);
    const { runId } = await loop.startRun("toy_notice", {}, { upstream: { summed: total } });
    await loop.offer(runId, noticeOffer("The total is 300."));
    expect((await loop.submit(runId, "complete")).result).toBe("review");
  });
});
