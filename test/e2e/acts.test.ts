import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActRefusal, createActRunner, type Ledger, payloadHash } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT, runCli } from "./processes.ts";
import { sendToyReminders, sent } from "./toy-act.ts";

// A person approves an act with the CLI, in its own process, and the code that holds the act
// performs it in another, both on one SQLite ledger file: the approval binds across processes
// to the exact payload the person approved.

const REVIEWER = "Reviewer One";
const NOW = "2026-05-01T09:00:00.000Z";
const PAYLOAD = [
  { to: "member-001", cents: 1500 },
  { to: "member-002", cents: 2500 },
];
const ACT_MODULE = join(ROOT, "test/e2e/toy-act.ts");

let dir: string;
let db: string;
let payloadFile: string;

async function start(ledger: Ledger, runId: string, settled: boolean): Promise<void> {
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

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "stillpoint-e2e-acts-"));
  db = join(dir, "ledger.db");
  payloadFile = join(dir, "payload.json");
  await writeFile(payloadFile, JSON.stringify(PAYLOAD));
  const ledger = SqliteLedger.open(db);
  try {
    await start(ledger, "run-upstream", true);
    await start(ledger, "run-001", true);
    await start(ledger, "run-open", false);
  } finally {
    ledger.close();
  }
});

afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

function approve(runId: string, ...inputs: string[]) {
  return runCli([
    "act",
    "approve",
    runId,
    "--by",
    REVIEWER,
    "--act",
    sendToyReminders.name,
    "--acts",
    ACT_MODULE,
    "--payload",
    payloadFile,
    ...(inputs.length === 0 ? [] : ["--input", ...inputs]),
    "--db",
    db,
  ]);
}

describe("approving an act with the CLI and performing it in code", () => {
  it("refuses to approve an act on a run that hasn't settled", async () => {
    const result = await approve("run-001", "run-open");
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/these haven't: run-open\. Nothing was approved\.\n$/);
  });

  it("performs once, on the exact payload approved, and shows the record", async () => {
    const approved = await approve("run-001", "run-upstream");
    expect(approved, approved.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(approved.stdout).toContain(`  payload  ${payloadHash(sendToyReminders, PAYLOAD)}`);
    const approvalSeq = Number(/as approval (\d+)\./.exec(approved.stdout)?.[1]);

    const ledger = SqliteLedger.open(db);
    try {
      const runner = createActRunner({ ledger, now: () => NOW });
      const perform = (payload: unknown) =>
        runner.perform(sendToyReminders, { runId: "run-001", approvalSeq, payload });
      await expect(perform([PAYLOAD[0]])).rejects.toMatchObject({
        constructor: ActRefusal,
        code: "payload_changed",
      });
      expect(await perform(PAYLOAD)).toEqual({ ok: true, receipt: { sent: 2 } });
      await expect(perform(PAYLOAD)).rejects.toMatchObject({ code: "approval_used" });
      expect(sent).toEqual([PAYLOAD]);
    } finally {
      ledger.close();
    }

    const shown = await runCli(["act", "show", "run-001", "--db", db]);
    expect(shown, shown.stderr).toMatchObject({ code: 0, stderr: "" });
    expect(shown.stdout.trimEnd().split("\n")).toEqual([
      "run-001 has 1 act approval.",
      "",
      expect.stringMatching(
        new RegExp(`^approval ${approvalSeq}  send_toy_reminders  by ${REVIEWER} at .+  used$`),
      ),
      `  payload  ${payloadHash(sendToyReminders, PAYLOAD)}`,
      "  inputs   run-001, run-upstream",
      `  performed ${approvalSeq + 1} at ${NOW}: ok, receipt {"sent":2}`,
    ]);
  });
});
