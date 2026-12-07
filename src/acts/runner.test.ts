import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { type Ledger, type LedgerEvent, LedgerRefusal, MemoryLedger } from "../ledger/index.ts";
import { SqliteLedger } from "../ledger/sqlite/index.ts";
import {
  type Act,
  ActRefusal,
  type ActRefusalCode,
  createActRunner,
  payloadHash,
} from "./index.ts";
import { type ActGuard, buildActRunner } from "./runner.ts";

// A toy act whose outside system is an array: what it holds is what reached the world.

const reminders = z.array(z.object({ to: z.string().min(1), cents: z.number().int().positive() }));

function toyAct(fail?: string) {
  const sent: z.output<typeof reminders>[] = [];
  const act: Act<typeof reminders, { sent: number }> = {
    name: "send_toy_reminders",
    description: "Sends each member a reminder of what they owe.",
    payload: reminders,
    perform: async (payload) => {
      sent.push(payload);
      if (fail !== undefined) throw new Error(fail);
      return { sent: payload.length };
    },
  };
  return { act, sent };
}

const PAYLOAD = [
  { to: "member-001", cents: 1500 },
  { to: "member-002", cents: 2500 },
];
const REVIEWER = "Reviewer One";
const NOW = "2026-05-01T09:00:00.000Z";

const ledgers: [string, () => Ledger][] = [
  ["the in-memory ledger", () => new MemoryLedger()],
  ["the SQLite ledger", () => SqliteLedger.open(":memory:")],
];

const opened: SqliteLedger[] = [];
afterEach(() => {
  for (const ledger of opened.splice(0)) ledger.close();
});

function open(make: () => Ledger): Ledger {
  const ledger = make();
  if (ledger instanceof SqliteLedger) opened.push(ledger);
  return ledger;
}

async function start(ledger: Ledger, runId: string): Promise<void> {
  await ledger.append({
    type: "run_started",
    runId,
    at: NOW,
    by: { kind: "agent" },
    contract: { name: "toy_split", version: 1 },
    stillpoint: "0.0.0-test",
    input: { groupId: "group-001" },
    population: "toy_split@1",
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
  });
}

async function settle(ledger: Ledger, runId: string): Promise<void> {
  await ledger.append({
    type: "settled",
    runId,
    at: NOW,
    by: { kind: "person", name: REVIEWER },
    offerSeq: 1,
    values: { total: 4000 },
    via: { type: "reviewed", seq: 1 },
  });
}

/** An approval as any writer of the ledger could record it, the runner's rules aside. */
async function recordApproval(
  ledger: Ledger,
  runId: string,
  inputs: string[],
  payload: unknown,
): Promise<number> {
  const { act } = toyAct();
  const event: LedgerEvent = {
    type: "act_approved",
    runId,
    at: NOW,
    by: { kind: "person", name: REVIEWER },
    act: act.name,
    payloadHash: payloadHash(act, payload),
    inputs,
  };
  return (await ledger.append(event)).seq;
}

async function refusal(promise: Promise<unknown>): Promise<ActRefusalCode> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof ActRefusal)) throw new Error(`Expected an ActRefusal, got ${error}`);
  return error.code;
}

async function actEvents(ledger: Ledger, runId: string) {
  return (await ledger.events(runId)).filter(
    (event) => event.type === "act_approved" || event.type === "act_performed",
  );
}

describe.each(ledgers)("the act runner on %s", (_, make) => {
  /** A settled run with a settled upstream run, and a runner over their ledger. */
  async function settledPair() {
    const ledger = open(make);
    await start(ledger, "run-upstream");
    await settle(ledger, "run-upstream");
    await start(ledger, "run-001");
    await settle(ledger, "run-001");
    return { ledger, runner: createActRunner({ ledger, now: () => NOW }) };
  }

  it("runs an approved act on settled inputs once, and records the approval and the attempt", async () => {
    const { ledger, runner } = await settledPair();
    const { act, sent } = toyAct();
    const approval = await runner.approve(act, {
      runId: "run-001",
      inputs: ["run-upstream"],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    expect(approval).toEqual({
      act: "send_toy_reminders",
      payloadHash: payloadHash(act, PAYLOAD),
      inputs: ["run-001", "run-upstream"],
      by: { kind: "person", name: REVIEWER },
      runId: "run-001",
      seq: 3,
    });

    // Key order isn't part of the payload: the same requests in another order of keys run.
    const reordered = PAYLOAD.map(({ cents, to }) => ({ cents, to }));
    const result = await runner.perform(act, {
      runId: "run-001",
      approvalSeq: approval.seq,
      payload: reordered,
    });
    expect(result).toEqual({ ok: true, receipt: { sent: 2 } });
    expect(sent).toEqual([PAYLOAD]);
    expect(await actEvents(ledger, "run-001")).toEqual([
      expect.objectContaining({ type: "act_approved", seq: 3 }),
      {
        type: "act_performed",
        runId: "run-001",
        at: NOW,
        by: { kind: "automated", name: "send_toy_reminders" },
        act: "send_toy_reminders",
        payloadHash: approval.payloadHash,
        approvalSeq: 3,
        result: { ok: true, receipt: { sent: 2 } },
        seq: 4,
      },
    ]);

    expect(
      await refusal(
        runner.perform(act, { runId: "run-001", approvalSeq: approval.seq, payload: PAYLOAD }),
      ),
    ).toBe("approval_used");
    expect(sent).toHaveLength(1);
  });

  it("refuses a payload changed since it was approved, calling nothing", async () => {
    const { ledger, runner } = await settledPair();
    const { act, sent } = toyAct();
    const { seq } = await runner.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    const changed = [PAYLOAD[0], { to: "member-002", cents: 2501 }];
    expect(
      await refusal(runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: changed })),
    ).toBe("payload_changed");
    expect(
      await refusal(
        runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD.slice(1) }),
      ),
    ).toBe("payload_changed");
    expect(sent).toEqual([]);
    expect(await actEvents(ledger, "run-001")).toHaveLength(1);

    // The refusals didn't use the approval: the payload approved still runs.
    expect(
      await runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD }),
    ).toEqual({ ok: true, receipt: { sent: 2 } });
  });

  it("refuses to perform before every input settles, calling nothing", async () => {
    const ledger = open(make);
    const runner = createActRunner({ ledger, now: () => NOW });
    const { act, sent } = toyAct();
    await start(ledger, "run-upstream");
    await start(ledger, "run-001");
    await settle(ledger, "run-001");
    const seq = await recordApproval(ledger, "run-001", ["run-001", "run-upstream"], PAYLOAD);
    const perform = () =>
      runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD });

    expect(await refusal(perform())).toBe("inputs_unsettled");
    expect(sent).toEqual([]);
    expect(await actEvents(ledger, "run-001")).toHaveLength(1);

    await settle(ledger, "run-upstream");
    expect(await perform()).toEqual({ ok: true, receipt: { sent: 2 } });
  });

  it("holds the run the act carries out to settlement, whether its approval names it or not", async () => {
    const ledger = open(make);
    const runner = createActRunner({ ledger, now: () => NOW });
    const { act, sent } = toyAct();
    await start(ledger, "run-upstream");
    await settle(ledger, "run-upstream");
    await start(ledger, "run-001");
    const seq = await recordApproval(ledger, "run-001", ["run-upstream"], PAYLOAD);
    expect(
      await refusal(runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD })),
    ).toBe("inputs_unsettled");
    expect(sent).toEqual([]);
  });

  it("refuses to approve before every input settles, or on a run that hasn't started", async () => {
    const ledger = open(make);
    const runner = createActRunner({ ledger, now: () => NOW });
    const { act } = toyAct();
    await start(ledger, "run-001");
    const approve = (runId: string, inputs: string[]) =>
      runner.approve(act, { runId, inputs, payload: PAYLOAD, by: REVIEWER });

    expect(await refusal(approve("run-001", []))).toBe("inputs_unsettled");
    await settle(ledger, "run-001");
    expect(await refusal(approve("run-001", ["run-never-started"]))).toBe("inputs_unsettled");
    await expect(approve("run-missing", [])).rejects.toMatchObject({
      constructor: LedgerRefusal,
      code: "unknown_run",
    });
    expect(await actEvents(ledger, "run-001")).toEqual([]);
  });

  it("refuses a payload its act's schema rejects, at approval and at performance", async () => {
    const { ledger, runner } = await settledPair();
    const { act, sent } = toyAct();
    const bad = [{ to: "member-001", cents: -5 }];
    expect(
      await refusal(
        runner.approve(act, { runId: "run-001", inputs: [], payload: bad, by: REVIEWER }),
      ),
    ).toBe("invalid_payload");
    const { seq } = await runner.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    expect(
      await refusal(runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: bad })),
    ).toBe("invalid_payload");
    expect(sent).toEqual([]);
    expect(await actEvents(ledger, "run-001")).toHaveLength(1);
  });

  it("refuses an approval that doesn't exist, isn't an approval, or approves another act", async () => {
    const { runner } = await settledPair();
    const { act, sent } = toyAct();
    const other = { ...act, name: "send_toy_receipts" };
    const { seq } = await runner.approve(other, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    for (const [runId, approvalSeq] of [
      ["run-001", 99],
      ["run-001", 1],
      ["run-001", seq],
      ["run-upstream", seq],
      ["run-missing", 1],
    ] as const) {
      expect(await refusal(runner.perform(act, { runId, approvalSeq, payload: PAYLOAD }))).toBe(
        "unapproved",
      );
    }
    expect(sent).toEqual([]);
  });

  it("records a failed attempt with its error, and the failure uses the approval", async () => {
    const { ledger, runner } = await settledPair();
    const { act, sent } = toyAct("The outside system timed out");
    const { seq } = await runner.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    expect(
      await runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD }),
    ).toEqual({ ok: false, error: "The outside system timed out" });
    expect((await actEvents(ledger, "run-001")).at(-1)).toMatchObject({
      type: "act_performed",
      approvalSeq: seq,
      result: { ok: false, error: "The outside system timed out" },
    });
    expect(
      await refusal(runner.perform(act, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD })),
    ).toBe("approval_used");
    expect(sent).toHaveLength(1);
  });

  it("lets one of two performs racing on one approval run, across runners over one ledger", async () => {
    const { ledger, runner } = await settledPair();
    const second = createActRunner({ ledger, now: () => NOW });
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { act, sent } = toyAct();
    const slow: typeof act = {
      ...act,
      perform: async (payload) => {
        await held;
        return act.perform(payload);
      },
    };
    const { seq } = await runner.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    const request = { runId: "run-001", approvalSeq: seq, payload: PAYLOAD };
    const outcomes = Promise.allSettled([
      runner.perform(slow, request),
      runner.perform(slow, request),
      second.perform(slow, request),
    ]);
    // The first is part way through the act when the others try.
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    const [first, ...rest] = await outcomes;
    expect(first).toEqual({ status: "fulfilled", value: { ok: true, receipt: { sent: 2 } } });
    for (const outcome of rest) {
      expect(outcome).toMatchObject({ status: "rejected", reason: { code: "approval_used" } });
    }
    expect(sent).toHaveLength(1);
    expect(
      (await actEvents(ledger, "run-001")).filter((event) => event.type === "act_performed"),
    ).toHaveLength(1);
  });

  it("performs the payload it checked, though the caller changes its object meanwhile", async () => {
    const { runner } = await settledPair();
    const { act, sent } = toyAct();
    const { seq } = await runner.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    const payload = structuredClone(PAYLOAD);
    const performing = runner.perform(act, { runId: "run-001", approvalSeq: seq, payload });
    payload.push({ to: "member-003", cents: 9900 });
    await performing;
    expect(sent).toEqual([PAYLOAD]);
  });

  it("keeps a receipt with no JSON form out of the record, but still records the act", async () => {
    const { ledger, runner } = await settledPair();
    const { act } = toyAct();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const odd: Act<typeof reminders> = { ...act, perform: async () => cyclic };
    const { seq } = await runner.approve(odd, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    expect(
      await runner.perform(odd, { runId: "run-001", approvalSeq: seq, payload: PAYLOAD }),
    ).toEqual({ ok: true, receipt: cyclic });
    expect((await actEvents(ledger, "run-001")).at(-1)).toMatchObject({
      type: "act_performed",
      result: { ok: true },
    });
  });
});

// Each guard alone is what stops the act: the same steps, on a runner built without it, reach the
// outside system. Taking either guard out of the runner fails the tests above.
describe("each guard on its own", () => {
  function runners(without: ActGuard) {
    const ledger = new MemoryLedger();
    return {
      ledger,
      guarded: createActRunner({ ledger, now: () => NOW }),
      unguarded: buildActRunner({ ledger, now: () => NOW }, { without }),
    };
  }

  it("the payload's hash is what keeps a changed payload from running", async () => {
    const { ledger, guarded, unguarded } = runners("payload");
    await start(ledger, "run-001");
    await settle(ledger, "run-001");
    const { act, sent } = toyAct();
    const { seq } = await guarded.approve(act, {
      runId: "run-001",
      inputs: [],
      payload: PAYLOAD,
      by: REVIEWER,
    });
    const changed = [{ to: "member-009", cents: 900000 }];
    const request = { runId: "run-001", approvalSeq: seq, payload: changed };

    expect(await refusal(guarded.perform(act, request))).toBe("payload_changed");
    expect(sent).toEqual([]);
    expect(await unguarded.perform(act, request)).toEqual({ ok: true, receipt: { sent: 1 } });
    expect(sent).toEqual([changed]);
  });

  it("settlement is what keeps an act from running before its inputs settle", async () => {
    const { ledger, guarded, unguarded } = runners("settlement");
    await start(ledger, "run-001");
    const { act, sent } = toyAct();
    const request = { runId: "run-001", inputs: [], payload: PAYLOAD, by: REVIEWER };

    // At approval: the guarded runner refuses; without the guard, the approval is recorded.
    expect(await refusal(guarded.approve(act, request))).toBe("inputs_unsettled");
    const { seq } = await unguarded.approve(act, request);

    // At performance, on an approval the ledger holds however it got there.
    const perform = { runId: "run-001", approvalSeq: seq, payload: PAYLOAD };
    expect(await refusal(guarded.perform(act, perform))).toBe("inputs_unsettled");
    expect(sent).toEqual([]);
    expect(await unguarded.perform(act, perform)).toEqual({ ok: true, receipt: { sent: 2 } });
    expect(sent).toEqual([PAYLOAD]);
  });
});
