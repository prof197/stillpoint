import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActRefusal,
  buildCase,
  createActRunner,
  createLoop,
  defineFulfiller,
  type FulfillContext,
  hashJson,
  type Ledger,
  lookupCallResultSchema,
  MemoryLedger,
  populationKey,
  RunError,
  type Rung,
  resume,
  run,
  type StoredEvent,
  startedRunSchema,
  submitResultSchema,
} from "stillpoint";
import { afterAll, describe, expect, it } from "vitest";
import { contract as split } from "../../examples/expense-split/contract.ts";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { outbox, sendPaymentRequests } from "../../examples/payment-requests/act.ts";
import { contract as requests } from "../../examples/payment-requests/contract.ts";
import { contract as settle } from "../../examples/settle-up/contract.ts";
import { netBalances } from "../../examples/settle-up/net.ts";
import { ROOT, runCli, serveOverStdio } from "./processes.ts";

// The example chain end to end: two trips' expense splits fan into one settle_up, reviewed and
// settled as one chain, and payment_requests waits for the netting to settle before it starts.
// Its settled requests are sent by an act, only under a person's approval of their exact payload.

const REVIEWER = "reviewer-one";
type Balances = Record<string, number>;

/** The balances the receipts determine, as the expense split's golden offers give them. */
const TRIP_BALANCES: Readonly<Record<string, Balances>> = {
  "trip-001": { alpha: 31500, bravo: -12000, charlie: -19500 },
  "trip-002": { alpha: 1641, bravo: -4692, charlie: -3091, delta: 6142 },
};

/** Largest debtor pays largest creditor until everyone is settled. */
function transfersFor(balances: Readonly<Balances>) {
  const left = Object.entries(balances).filter(([, cents]) => cents !== 0);
  const transfers: { from: string; to: string; cents: number }[] = [];
  for (;;) {
    left.sort(([, a], [, b]) => a - b);
    const debtor = left[0];
    const creditor = left.at(-1);
    if (debtor === undefined || creditor === undefined || debtor[1] >= 0) return transfers;
    const cents = Math.min(-debtor[1], creditor[1]);
    transfers.push({ from: debtor[0], to: creditor[0], cents });
    debtor[1] += cents;
    creditor[1] -= cents;
    for (let i = left.length - 1; i >= 0; i--) if (left[i]?.[1] === 0) left.splice(i, 1);
  }
}

// Plain code fills the netting from the trips' balances, citing every trip it read.
const netter = defineFulfiller({
  name: "plain_netter",
  version: 1,
  source: import.meta.url,
  config: { transfers: "largest debtor pays largest creditor" },
  fulfill: ({ input, run: started }: FulfillContext<{ trips: { balances: Balances }[] }>) => {
    const balances = netBalances(input.trips);
    const cite = (started.upstream ?? []).map(({ sourceId }) => ({ source: sourceId }));
    return {
      values: { balances, transfers: transfersFor(balances) },
      citations: { balances: cite, transfers: cite },
    };
  },
});

const dollars = (cents: number) =>
  `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;

/** One request per transfer, each part cited where it was copied from. */
function requestsOffer(transfers: readonly { from: string; to: string; cents: number }[]) {
  const source = "upstream-settlement-1";
  const citations: Record<string, { source: string; at: string }[]> = {};
  transfers.forEach((_, i) => {
    citations[`requests.${i}.payer`] = [{ source, at: `transfers.${i}.from` }];
    citations[`requests.${i}.payee`] = [{ source, at: `transfers.${i}.to` }];
    citations[`requests.${i}.cents`] = [{ source, at: `transfers.${i}.cents` }];
    citations[`requests.${i}.note`] = [{ source, at: `transfers.${i}` }];
  });
  return {
    values: {
      requests: transfers.map(({ from, to, cents }) => ({
        payer: from,
        payee: to,
        cents,
        note: `Your share of the trips: please pay ${to} ${dollars(cents)}.`,
      })),
    },
    citations,
  };
}

const SPLIT_POPULATION = populationKey({ contract: split, fulfiller: splitter.identity });
const SETTLE_POPULATION = populationKey({ contract: settle, fulfiller: netter.identity });

function setup() {
  const ledger = new MemoryLedger();
  let ticks = 0;
  let runs = 0;
  const now = () => new Date(Date.UTC(2026, 5, 1, 9, 0, 0, ticks++)).toISOString();
  const loop = createLoop({
    ledger,
    contracts: [split, settle, requests],
    now,
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    // One clean run in a thousand: none of this test's runs at auto is a spot check.
    spotCheckEvery: { expense_split: 1000, settle_up: 1000, payment_requests: 1000 },
  });
  const trip = async (tripId: string) =>
    (await run(split, { tripId }, splitter, { api: loop })).runId;
  /** A settle_up run over the trips, filled once by the netter as its fulfiller would. */
  const netting = async (trips: readonly string[]) => {
    const started = await loop.startRun(
      "settle_up",
      {},
      { upstream: { trips }, fulfiller: netter.identity },
    );
    const view = await loop.getRun(started.runId);
    const offer = await netter.fulfill({
      run: started,
      input: settle.input.parse(view.input),
      config: netter.config,
      attempt: 1,
      previous: undefined,
      lookup: () => Promise.reject(new Error("settle_up has no lookups")),
    });
    await loop.offer(started.runId, offer);
    return { runId: started.runId, submit: await loop.submit(started.runId, "complete") };
  };
  return { ledger, loop, now, trip, netting };
}

async function promote(ledger: Ledger, population: string, at: string): Promise<void> {
  const content = { population, note: "synthetic" };
  const from: Rung = await ledger.rungOf(population);
  await ledger.decide({
    type: "decided",
    population,
    at,
    by: { kind: "person", name: REVIEWER },
    action: "promote",
    from,
    to: "auto",
    reason: "The synthetic case says so.",
    case: { hash: hashJson(content), content },
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof RunError)) throw new Error(`Expected a RunError, got ${String(error)}`);
  return error.code;
}

const settledOf = (events: readonly StoredEvent[]) => events.find((e) => e.type === "settled");

describe("the example chain, in process", () => {
  it("reviews two trips and their netting as one, refills on a correction, and settles together", async () => {
    const { ledger, loop, trip, netting } = setup();
    const first = await trip("trip-001");
    const second = await trip("trip-002");
    const net = await netting([first, second]);
    // At assist the chain gets one review: every run waits for a person.
    expect(net.submit.result).toBe("review");
    expect((await loop.getRun(net.runId)).chain).toEqual([first, second, net.runId]);
    expect((await loop.getRun(net.runId)).input).toEqual({
      trips: [
        { balances: { alpha: 31500, bravo: -12000, charlie: -19500 } },
        { balances: { alpha: 1641, bravo: -4692, charlie: -3091, delta: 6142 } },
      ],
    });

    // payment_requests waits for the netting to settle.
    expect(
      await codeOf(loop.startRun("payment_requests", {}, { upstream: { settlement: net.runId } })),
    ).toBe("upstream_waiting");

    // A person moves 100 cents between two people on the second trip, overriding the receipts.
    const corrected = { alpha: 1741, bravo: -4792, charlie: -3091, delta: 6142 };
    await loop.correct(second, {
      by: REVIEWER,
      values: { balances: corrected, transfers: transfersFor(corrected) },
      override: { reason: "A receipt's split was agreed differently on the trip." },
    });
    const refilled = await loop.getRun(net.runId);
    expect(refilled.status).toBe("open");
    expect(refilled.reasons).toEqual([
      expect.objectContaining({ kind: "refilled", runs: [second], fields: ["balances"] }),
    ]);
    expect(refilled.reasons[0]?.message).toMatch(/The run is open for you again/);
    // Approve-the-rest approves the first trip and leaves the netting with its fulfiller.
    const partial = await loop.approveRest(first, { by: REVIEWER });
    expect(partial).toMatchObject({ status: "review", approved: [first] });
    expect(partial.undecided?.map((u) => u.runId)).toEqual([net.runId]);

    // The netting goes back to its fulfiller, which offers again from the refilled input.
    const resumed = await resume(settle, net.runId, netter, { api: loop });
    expect(resumed.submit.result).toBe("review");
    expect(resumed.attempts[0]?.offer.values.balances).toEqual({
      alpha: 33241,
      bravo: -16792,
      charlie: -22591,
      delta: 6142,
    });

    // Approve-the-rest approves the netting, and the chain settles in one append.
    const rest = await loop.approveRest(net.runId, { by: REVIEWER });
    expect(rest).toMatchObject({ status: "settled", approved: [net.runId] });
    const settlements = await Promise.all(
      [first, second, net.runId].map(async (id) => settledOf(await ledger.events(id))),
    );
    expect(settlements.map((s) => s?.type === "settled" && s.chain)).toEqual([
      [first, second, net.runId],
      [first, second, net.runId],
      [first, second, net.runId],
    ]);
    expect(new Set(settlements.map((s) => s?.at)).size).toBe(1);

    // Now payment_requests starts from the settled netting and fills one request per transfer.
    const started = await loop.startRun(
      "payment_requests",
      {},
      { upstream: { settlement: net.runId } },
    );
    const transfers = started.upstream?.[0]?.values.transfers as {
      from: string;
      to: string;
      cents: number;
    }[];
    expect(transfers).toEqual(
      transfersFor({ alpha: 33241, bravo: -16792, charlie: -22591, delta: 6142 }),
    );
    const offered = await loop.offer(started.runId, requestsOffer(transfers));
    expect(offered.findings).toEqual([]);
    expect((await loop.submit(started.runId, "complete")).result).toBe("review");

    // The requests are sent only once a person approves the exact payload, after they settle.
    outbox.length = 0;
    const acts = createActRunner({ ledger, now: () => "2026-06-02T09:00:00.000Z" });
    const draft = requestsOffer(transfers).values;
    const inputs = [net.runId, first, second];
    const early = await acts
      .approve(sendPaymentRequests, { runId: started.runId, inputs, payload: draft, by: REVIEWER })
      .catch((e: unknown) => e);
    expect(early).toBeInstanceOf(ActRefusal);
    expect((early as ActRefusal).code).toBe("inputs_unsettled");

    await loop.approve(started.runId, { by: REVIEWER, offerSeq: offered.offerSeq });
    const settled = settledOf(await ledger.events(started.runId));
    const payload = {
      requests: (settled?.type === "settled" ? settled.values.requests : []) as unknown[],
    };
    const approval = await acts.approve(sendPaymentRequests, {
      runId: started.runId,
      inputs,
      payload,
      by: REVIEWER,
    });
    const send = (body: unknown) =>
      acts.perform(sendPaymentRequests, {
        runId: started.runId,
        approvalSeq: approval.seq,
        payload: body as typeof payload,
      });
    const changed = { requests: payload.requests.slice(1) };
    expect(((await send(changed).catch((e: unknown) => e)) as ActRefusal).code).toBe(
      "payload_changed",
    );
    expect(outbox).toEqual([]);

    expect(await send(payload)).toEqual({
      ok: true,
      receipt: { sent: transfers.map((_, i) => `request-00${i + 1}`) },
    });
    expect(outbox.map(({ payee, cents }) => ({ payee, cents }))).toEqual(
      transfers.map(({ to, cents }) => ({ payee: to, cents })),
    );
    expect(((await send(payload).catch((e: unknown) => e)) as ActRefusal).code).toBe(
      "approval_used",
    );
    expect(outbox).toHaveLength(transfers.length);
  });

  it("settles a clean chain at auto unread, and starts payment_requests at once", async () => {
    const { ledger, loop, now, trip, netting } = setup();
    await promote(ledger, SPLIT_POPULATION, now());
    await promote(ledger, SETTLE_POPULATION, now());
    const first = await trip("trip-001");
    const second = await trip("trip-002");
    const net = await netting([first, second]);
    expect(net.submit.result).toBe("settled");
    const started = await loop.startRun(
      "payment_requests",
      {},
      { upstream: { settlement: net.runId } },
    );
    expect(started.upstream?.[0]?.runId).toBe(net.runId);
    for (const id of [first, second, net.runId]) {
      const events = await ledger.events(id);
      expect(settledOf(events)).toBeDefined();
      expect(events.some((e) => e.type === "reviewed")).toBe(false);
    }
  });

  it("counts a netting whose trip transfers were corrected, but not one whose trip balances were", async () => {
    const { ledger, loop, now, trip, netting } = setup();
    // Balances corrected on a trip: the netting is refilled, offered again and approved.
    const a = await trip("trip-001");
    const b = await trip("trip-002");
    const out = await netting([a, b]);
    const corrected = { alpha: 1741, bravo: -4792, charlie: -3091, delta: 6142 };
    await loop.correct(b, {
      by: REVIEWER,
      values: { balances: corrected, transfers: transfersFor(corrected) },
      override: { reason: "A receipt's split was agreed differently on the trip." },
    });
    await resume(settle, out.runId, netter, { api: loop });
    await loop.approveRest(out.runId, { by: REVIEWER });

    // Transfers corrected on a trip: the netting reads only balances, so nothing is refilled.
    const c = await trip("trip-004");
    const d = await trip("trip-006");
    const kept = await netting([c, d]);
    await loop.correct(c, {
      by: REVIEWER,
      values: {
        transfers: [
          { from: "bravo", to: "alpha", cents: 2500 },
          { from: "bravo", to: "alpha", cents: 2500 },
        ],
      },
    });
    expect((await ledger.events(kept.runId)).some((e) => e.type === "upstream_changed")).toBe(
      false,
    );
    await loop.approveRest(kept.runId, { by: REVIEWER });

    const shown = await buildCase(ledger, SETTLE_POPULATION, {
      contracts: [split, settle, requests],
      at: now(),
    });
    expect(shown.agreement[0]).toMatchObject({ reviewer: "person", clean: 1, agreed: 1 });
    expect(shown.upstreamOut).toEqual([
      {
        runId: out.runId,
        startedAt: expect.any(String),
        evidence: "live",
        upstream: [{ runId: b, dependency: "trips", why: "changed", fields: ["balances"] }],
      },
    ]);
  });
});

describe("the example chain, over MCP and the CLI", () => {
  let dir: string | undefined;
  afterAll(async () => {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  });

  it("starts a netting from two trips' runs over start_run, and approves the rest from the CLI", async () => {
    dir = await mkdtemp(join(tmpdir(), "stillpoint-chain-"));
    const db = join(dir, "ledger.db");
    const modules = ["expense-split", "settle-up", "payment-requests"].map((name) =>
      join(ROOT, "examples", name, "contract.ts"),
    );
    let server = await serveOverStdio({ modules, db, label: "e2e-chain" });
    const trips: string[] = [];
    let netting = "";
    try {
      for (const tripId of ["trip-001", "trip-002"]) {
        const { runId } = startedRunSchema.parse(
          await server.expectOk("expense_split__start_run", { input: { tripId } }),
        );
        const { sourceId } = lookupCallResultSchema.parse(
          await server.expectOk("expense_split__get_expenses", { runId, args: { tripId } }),
        );
        const right = TRIP_BALANCES[tripId] ?? {};
        const cite = [{ source: sourceId }];
        await server.expectOk("expense_split__offer", {
          runId,
          values: { balances: right, transfers: transfersFor(right) },
          citations: { balances: cite, transfers: cite },
        });
        const submitted = submitResultSchema.parse(
          await server.expectOk("expense_split__submit", { runId }),
        );
        expect(submitted.result).toBe("review");
        trips.push(runId);
      }

      const started = startedRunSchema.parse(
        await server.expectOk("settle_up__start_run", { upstream: { trips } }),
      );
      netting = started.runId;
      expect(started.upstream?.map((link) => link.sourceId)).toEqual([
        "upstream-trips-1",
        "upstream-trips-2",
      ]);
      const balances = netBalances(
        (started.upstream ?? []).map((link) => link.values as { balances: Balances }),
      );
      const cite = [{ source: "upstream-trips-1" }, { source: "upstream-trips-2" }];
      await server.expectOk("settle_up__offer", {
        runId: netting,
        values: { balances, transfers: transfersFor(balances) },
        citations: { balances: cite, transfers: cite },
      });
      expect(
        submitResultSchema.parse(await server.expectOk("settle_up__submit", { runId: netting }))
          .result,
      ).toBe("review");

      const early = await server.call("payment_requests__start_run", {
        upstream: { settlement: netting },
      });
      expect(early).toMatchObject({
        ok: false,
        message: expect.stringMatching(/^upstream_waiting: /),
      });
    } finally {
      await server.close();
    }

    const list = await runCli(["review", "list", "--db", db]);
    expect(list.stdout).toContain("Chains, each reviewed together and settled together");
    expect(list.stdout).toContain(`  ${[...trips, netting].join(", ")}`);

    const rest = await runCli(["approve-rest", netting, "--by", REVIEWER, "--db", db]);
    expect(rest, rest.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(rest.stdout.trimEnd().split("\n")).toEqual([
      `Approved ${[...trips, netting].join(", ")} by ${REVIEWER}, each on its own run.`,
      `${netting} settled with its chain.`,
    ]);

    server = await serveOverStdio({ modules, db, label: "e2e-chain" });
    try {
      const started = startedRunSchema.parse(
        await server.expectOk("payment_requests__start_run", { upstream: { settlement: netting } }),
      );
      expect(started.upstream?.[0]).toMatchObject({
        runId: netting,
        sourceId: "upstream-settlement-1",
      });
    } finally {
      await server.close();
    }
  }, 30_000);
});
