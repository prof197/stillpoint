import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { type Act, createActRunner, payloadHash } from "../../acts/index.ts";
import { type Ledger, MemoryLedger } from "../../ledger/index.ts";
import { createHandlers } from "../create.ts";
import { CommandFailure, type Handlers, UNBUILT } from "../handlers.ts";
import { buildProgram } from "../program.ts";

const reminders = z.array(z.object({ to: z.string().min(1), cents: z.number().int().positive() }));
const sendReminders: Act<typeof reminders, { sent: number }> = {
  name: "send_toy_reminders",
  description: "Sends each member a reminder of what they owe.",
  payload: reminders,
  perform: async (payload) => ({ sent: payload.length }),
};

const PAYLOAD = [{ to: "member-001", cents: 1500 }];
const REVIEWER = "Reviewer One";
const NOW = "2026-05-01T09:00:00.000Z";

const dir = mkdtempSync(join(tmpdir(), "stillpoint-acts-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const payloadFile = file("payload.json", JSON.stringify(PAYLOAD));

/** Parses one command line, recording which handler got which arguments. */
async function parse(argv: string[]): Promise<[string, unknown][]> {
  const calls: [string, unknown][] = [];
  const handlers = Object.fromEntries(
    Object.keys(UNBUILT).map((name) => [
      name,
      async (args: unknown) => {
        calls.push([name, args]);
      },
    ]),
  ) as unknown as Handlers;
  await buildProgram(handlers).parseAsync(argv, { from: "user" });
  return calls;
}

async function startSettled(ledger: Ledger, runId: string, settled = true): Promise<void> {
  await ledger.append({
    type: "run_started",
    runId,
    at: NOW,
    by: { kind: "agent" },
    contract: { name: "toy_split", version: 1 },
    stillpoint: "0.0.0-test",
    input: {},
    population: "toy_split@1",
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
  });
  if (!settled) return;
  await ledger.append({
    type: "settled",
    runId,
    at: NOW,
    by: { kind: "person", name: REVIEWER },
    offerSeq: 1,
    values: {},
    via: { type: "reviewed", seq: 1 },
  });
}

function setup(ledger: Ledger) {
  const lines: string[] = [];
  const modules: Record<string, Record<string, unknown>> = {
    "acts.ts": { sendReminders, helper: () => 1, notAnAct: { name: "x" } },
    "copy.ts": { sendReminders },
    "clash.ts": { other: { ...sendReminders } },
  };
  const handlers = createHandlers({
    openReview: () => Promise.reject(new Error("no review here")),
    openLedger: async () => ledger,
    now: () => NOW,
    output: { out: (line) => lines.push(line), err: (line) => lines.push(line) },
    importModule: async (path) => {
      const module = modules[path];
      if (module === undefined) throw new Error(`Cannot find module ${path}`);
      return module;
    },
  });
  return { handlers, lines };
}

async function failure(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CommandFailure)) throw new Error(`Expected a CommandFailure: ${error}`);
  return error.problems;
}

describe("the act commands", () => {
  it("parse act approve and act show", async () => {
    expect(
      await parse([
        "act",
        "approve",
        "run-001",
        "--by",
        REVIEWER,
        "--act",
        "send_toy_reminders",
        "--acts",
        "a.ts",
        "b.ts",
        "--payload",
        "payload.json",
        "--input",
        "run-000",
      ]),
    ).toEqual([
      [
        "actApprove",
        {
          db: "stillpoint.db",
          runId: "run-001",
          by: REVIEWER,
          act: "send_toy_reminders",
          acts: ["a.ts", "b.ts"],
          payload: "payload.json",
          inputs: ["run-000"],
        },
      ],
    ]);
    expect(await parse(["act", "show", "run-001", "--db", "x.db"])).toEqual([
      ["actShow", { db: "x.db", runId: "run-001" }],
    ]);
  });

  it("approve records a person's approval of the payload in the file, which the runner then performs", async () => {
    const ledger = new MemoryLedger();
    await startSettled(ledger, "run-000");
    await startSettled(ledger, "run-001");
    const { handlers, lines } = setup(ledger);
    await handlers.actApprove({
      db: "ledger.db",
      runId: "run-001",
      by: REVIEWER,
      act: "send_toy_reminders",
      acts: ["acts.ts", "copy.ts"],
      payload: payloadFile,
      inputs: ["run-000"],
    });
    const hash = payloadHash(sendReminders, PAYLOAD);
    expect(lines).toEqual([
      `send_toy_reminders approved on run-001 by ${REVIEWER}, as approval 3.`,
      `  payload  ${hash}`,
      "  inputs   run-001, run-000",
      "It performs once, on this exact payload, under approval 3 on run-001.",
    ]);

    const runner = createActRunner({ ledger, now: () => NOW });
    await runner.perform(sendReminders, { runId: "run-001", approvalSeq: 3, payload: PAYLOAD });
    lines.length = 0;
    await handlers.actShow({ db: "ledger.db", runId: "run-001" });
    expect(lines).toEqual([
      "run-001 has 1 act approval.",
      "",
      `approval 3  send_toy_reminders  by ${REVIEWER} at ${NOW}  used`,
      `  payload  ${hash}`,
      "  inputs   run-001, run-000",
      `  performed 4 at ${NOW}: ok, receipt {"sent":1}`,
    ]);
  });

  it("approve refuses what the runner refuses, and says nothing was approved", async () => {
    const ledger = new MemoryLedger();
    await startSettled(ledger, "run-001", false);
    const { handlers } = setup(ledger);
    const approve = (overrides: Partial<Parameters<Handlers["actApprove"]>[0]>) =>
      handlers.actApprove({
        db: "ledger.db",
        runId: "run-001",
        by: REVIEWER,
        act: "send_toy_reminders",
        acts: ["acts.ts"],
        payload: payloadFile,
        inputs: [],
        ...overrides,
      });

    expect((await failure(approve({})))[0]).toMatch(
      /^An act is approved only once every run it draws on has settled; these haven't: run-001\. Nothing was approved\.$/,
    );
    expect((await failure(approve({ runId: "run-missing" })))[0]).toBe(
      'Run "run-missing" hasn\'t started. Nothing was approved.',
    );
    expect(
      (await failure(approve({ payload: file("bad.json", '[{"to":"member-001"}]') })))[0],
    ).toMatch(/^Not a payload for send_toy_reminders: /);
    expect(await failure(approve({ payload: file("broken.json", "[") }))).toEqual([
      expect.stringMatching(/broken\.json: isn't JSON: /),
    ]);
    expect(await failure(approve({ payload: join(dir, "absent.json") }))).toEqual([
      expect.stringMatching(/absent\.json: couldn't read it: /),
    ]);
    expect(await ledger.events("run-001")).toHaveLength(1);
  });

  it("approve names the act it can't find, or two that share its name", async () => {
    const { handlers } = setup(new MemoryLedger());
    const approve = (act: string, acts: string[]) =>
      handlers.actApprove({
        db: "ledger.db",
        runId: "run-001",
        by: REVIEWER,
        act,
        acts,
        payload: payloadFile,
        inputs: [],
      });
    expect(await failure(approve("send_toy_receipts", ["acts.ts"]))).toEqual([
      'no act is named "send_toy_receipts"; the modules export send_toy_reminders',
    ]);
    expect(await failure(approve("send_toy_reminders", ["missing.ts"]))).toEqual([
      "missing.ts: couldn't import it: Cannot find module missing.ts",
    ]);
    expect(await failure(approve("send_toy_reminders", ["acts.ts", "clash.ts"]))).toEqual([
      'two acts are named "send_toy_reminders": acts.ts#sendReminders, clash.ts#other',
    ]);
  });

  it("show lists a run's approvals, unused and failed, and refuses a run that doesn't exist", async () => {
    const ledger = new MemoryLedger();
    await startSettled(ledger, "run-001");
    const { handlers, lines } = setup(ledger);
    await handlers.actShow({ db: "ledger.db", runId: "run-001" });
    expect(lines).toEqual(["run-001 has no act approvals."]);

    const runner = createActRunner({ ledger, now: () => NOW });
    const failing: typeof sendReminders = {
      ...sendReminders,
      perform: () => Promise.reject(new Error("The outside system timed out")),
    };
    const request = { runId: "run-001", inputs: [], payload: PAYLOAD, by: REVIEWER };
    const first = await runner.approve(failing, request);
    await runner.perform(failing, { runId: "run-001", approvalSeq: first.seq, payload: PAYLOAD });
    await runner.approve(sendReminders, request);
    lines.length = 0;
    await handlers.actShow({ db: "ledger.db", runId: "run-001" });
    expect(lines).toEqual([
      "run-001 has 2 act approvals.",
      "",
      `approval 3  send_toy_reminders  by ${REVIEWER} at ${NOW}  used`,
      `  payload  ${first.payloadHash}`,
      "  inputs   run-001",
      `  performed 4 at ${NOW}: failed: The outside system timed out`,
      "",
      `approval 5  send_toy_reminders  by ${REVIEWER} at ${NOW}  unused`,
      `  payload  ${first.payloadHash}`,
      "  inputs   run-001",
    ]);

    // An attempt the runner wouldn't have recorded, under no approval, is shown, not dropped.
    await ledger.append({
      type: "act_performed",
      runId: "run-001",
      at: NOW,
      by: { kind: "automated", name: "send_toy_reminders" },
      act: "send_toy_reminders",
      payloadHash: first.payloadHash,
      approvalSeq: 1,
      result: { ok: true },
    });
    lines.length = 0;
    await handlers.actShow({ db: "ledger.db", runId: "run-001" });
    expect(lines.slice(-3)).toEqual([
      "",
      "Attempts under no approval on this run:",
      `  performed 6 at ${NOW}: ok`,
    ]);

    expect(await failure(handlers.actShow({ db: "ledger.db", runId: "run-missing" }))).toEqual([
      "There's no run run-missing",
    ]);
  });
});
