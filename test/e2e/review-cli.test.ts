import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type LabeledCase, offerResultSchema, submitResultSchema } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contract as donorLetter } from "../../examples/donor-letter/contract.ts";
import { contract as expenseSplit } from "../../examples/expense-split/contract.ts";
import {
  contractModule,
  type Example,
  examples,
  goldenNamed,
  startOverTools,
  toolOf,
} from "./goldens.ts";
import { writeGoldenAnswers } from "./judgment.ts";
import { runCli, type StdioServer, serveOverStdio } from "./processes.ts";

// The person's side, on the ledger a real server wrote: the review commands run as child
// processes, as a person would run them, and the ledger then holds each decision as a case.

const REVIEWER = "reviewer-one";

function example(name: string): Example {
  const found = examples.find((e) => e.name === name);
  if (found === undefined) throw new Error(`no example ${name}`);
  return found;
}

const split = example("expense-split");
const invoice = example("invoice");
const meeting = example("meeting-actions");
const donor = example("donor-letter");

let dir: string;
let db: string;

/** The runs waiting for a person once the agent is done, each with the offer it ended on. */
const runs = {
  clean: { runId: "", offerSeq: 0 },
  flagged: { runId: "", offerSeq: 0 },
  exhausted: { runId: "", offerSeq: 0, sources: new Map<string, string>() },
  rejected: { runId: "", offerSeq: 0 },
  judged: { runId: "", offerSeq: 0 },
};

// Each run here makes one offer, which the CLI numbers 1 within its run; the server's offerSeq
// is the ledger's event number, which also counts the run's start and lookups.
const ONLY_OFFER = "1";

/** Fills one golden offer through the server's tools and submits it `times` times. */
async function fill(server: StdioServer, on: Example, id: string, times = 1) {
  const started = await startOverTools(server, on, { id, golden: goldenNamed(on, id) });
  const { offerSeq } = offerResultSchema.parse(
    await server.expectOk(toolOf(on, "offer"), started.offer),
  );
  let last: unknown;
  for (let i = 0; i < times; i++) {
    last = await server.expectOk(toolOf(on, "submit"), { runId: started.runId });
  }
  expect(submitResultSchema.parse(last).result).toBe("review");
  return { runId: started.runId, offerSeq, sources: started.ids };
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "stillpoint-e2e-"));
  db = join(dir, "ledger.db");
  // The donor letter's judgment answers from the golden offers' answers, with no model.
  const answers = join(dir, "answers.jsonl");
  await writeGoldenAnswers([donor], answers);
  const server = await serveOverStdio({
    modules: [split, invoice, meeting, donor].map(contractModule),
    db,
    label: "e2e-review",
    answers,
  });
  try {
    runs.clean = await fill(server, split, "settled-even-split");
    runs.flagged = await fill(server, split, "review-too-many-transfers");
    runs.exhausted = await fill(server, invoice, "blocked-over-po", 3);
    runs.rejected = await fill(server, meeting, "review-eleven-items");
    runs.judged = await fill(server, donor, "review-a-thousand-at-three");
  } finally {
    // The server lets go of the ledger before the person opens it.
    await server.close();
  }
}, 30_000);

afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

/** A review command that must succeed; its output lines. */
async function cli(...args: string[]): Promise<string[]> {
  const result = await runCli([...args, "--db", db]);
  expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
  return result.stdout.trimEnd().split("\n");
}

describe("reviewing runs with the CLI", () => {
  it("lists every waiting run with why it waits", async () => {
    const lines = await cli("review", "list");
    expect(lines[0]).toBe("5 runs wait for review.");
    const row = (runId: string) => lines.find((line) => line.includes(runId));
    expect(row(runs.clean.runId)).toMatch(
      new RegExp(`expense_split@${expenseSplit.version} +assist$`),
    );
    expect(row(runs.flagged.runId)).toMatch(/flag minimal_transfers at transfers; assist$/);
    expect(row(runs.exhausted.runId)).toMatch(
      /invoice_from_po@2 +blocker billed_within_po at lines; exhausted after 3 of 3 blocked submits$/,
    );
    expect(row(runs.rejected.runId)).toMatch(/flag at_most_ten_items at items; assist$/);
    expect(row(runs.judged.runId)).toMatch(
      new RegExp(`donor_thank_you@${donorLetter.version} +flag judgment at letter; assist$`),
    );
  });

  it("shows a run with the offer number an approval names, counted within the run", async () => {
    const { runId } = runs.clean;
    const lines = await cli("review", "show", runId);
    expect(lines[0]).toBe(`${runId}  expense_split@${expenseSplit.version}  review`);
    expect(lines).toContain(`Values (offer ${ONLY_OFFER}, by the agent)`);
    expect(lines).toContain("  assist: every run in this population waits for a person");
    expect(lines.at(-1)).toBe(
      `To approve offer ${ONLY_OFFER}: stillpoint approve ${runId} --by <name> --offer ${ONLY_OFFER}`,
    );
  });

  it("approves the offer a person saw, settling the run", async () => {
    const { runId } = runs.clean;
    const lines = await cli("approve", runId, "--offer", ONLY_OFFER, "--by", REVIEWER);
    expect(lines[0]).toBe(`${runId} settled by ${REVIEWER}.`);
  });

  it("approves a flagged run with a verdict on its flag", async () => {
    const { runId } = runs.flagged;
    const lines = await cli(
      "approve",
      runId,
      "--offer",
      ONLY_OFFER,
      "--by",
      REVIEWER,
      "--verdict",
      "minimal_transfers=right",
    );
    expect(lines[0]).toBe(`${runId} settled by ${REVIEWER}.`);
  });

  it("takes a person's answers to a judged run only with its contract", async () => {
    const { runId } = runs.judged;
    const approve = ["approve", runId, "--offer", ONLY_OFFER, "--by", REVIEWER];
    const answers = ["--answer", "warmth=4"];
    const refused = await runCli([...approve, ...answers, "--db", db]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/^--answer needs --contracts/);

    const lines = await cli(
      ...approve,
      ...answers,
      "--contracts",
      contractModule(donor),
      "--verdict",
      "judgment:warmth@letter=wrong",
    );
    expect(lines[0]).toBe(`${runId} settled by ${REVIEWER}.`);
  });

  it("refuses to approve over a blocker", async () => {
    const { runId } = runs.exhausted;
    const result = await runCli([
      "approve",
      runId,
      "--offer",
      ONLY_OFFER,
      "--by",
      REVIEWER,
      "--db",
      db,
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/^An approval can't settle a draft with a blocker/);
  });

  it("settles an exhausted run by a correction that overrides its blocker", async () => {
    const { runId, sources } = runs.exhausted;
    const lines = await cli(
      "correct",
      runId,
      "freightCents=0",
      "totalCents=210000",
      "--by",
      REVIEWER,
      "--contracts",
      contractModule(invoice),
      "--cite",
      `freightCents=${sources.get("po")}`,
      `totalCents=${sources.get("estimate")}@lines`,
      "--note",
      "freightCents=Freight waived on the overrun",
      "--override",
      "The buyer raised the PO to cover the estimate",
    );
    expect(lines[0]).toBe(`${runId} settled by ${REVIEWER}.`);
    expect(lines).toContain("  freightCents  0");
    expect(lines).toContain("  totalCents  210000");
  });

  it("rejects a run, closing it unsettled", async () => {
    const { runId } = runs.rejected;
    const lines = await cli(
      "reject",
      runId,
      "--by",
      REVIEWER,
      "--reason",
      "Two meetings' notes were merged into one list",
    );
    expect(lines).toEqual([`${runId} rejected by ${REVIEWER}.`]);
    expect(await cli("review", "list")).toEqual(["No runs are waiting for review."]);
  });

  it("keeps every review as a labeled case", async () => {
    const ledger = SqliteLedger.open(db);
    try {
      const cases = await ledger.cases();
      const caseOf = (runId: string): LabeledCase => {
        const found = cases.filter((c) => c.runId === runId);
        expect(found).toHaveLength(1);
        return found[0] as LabeledCase;
      };
      expect(cases).toHaveLength(5);
      for (const c of cases) expect(c.reviewer).toEqual({ kind: "person", name: REVIEWER });

      const clean = caseOf(runs.clean.runId);
      expect(clean).toMatchObject({
        action: "approve",
        agentOfferSeq: runs.clean.offerSeq,
        acceptedValues: clean.agentValues,
        changedFields: [],
        changes: [],
        verdicts: [],
      });

      expect(caseOf(runs.flagged.runId)).toMatchObject({
        action: "approve",
        verdicts: [{ checkId: "minimal_transfers", path: ["transfers"], verdict: "right" }],
      });

      const corrected = caseOf(runs.exhausted.runId);
      expect(corrected).toMatchObject({
        action: "correct",
        agentOfferSeq: runs.exhausted.offerSeq,
        changedFields: ["freightCents", "totalCents"],
        changes: [
          { field: "freightCents", before: 5000, after: 0, note: "Freight waived on the overrun" },
          { field: "totalCents", before: 215000, after: 210000 },
        ],
        overrideReason: "The buyer raised the PO to cover the estimate",
        acceptedValues: { ...corrected.agentValues, freightCents: 0, totalCents: 210000 },
      });
      expect(corrected.rejectReason).toBeUndefined();

      // The person's answers and their verdict on the judgment's flag, kept with the review.
      expect(caseOf(runs.judged.runId)).toMatchObject({
        action: "approve",
        verdicts: [{ checkId: "judgment", path: ["letter"], verdict: "wrong" }],
      });
      const reviewed = (await ledger.events(runs.judged.runId)).find(
        (event) => event.type === "reviewed",
      );
      expect(reviewed).toMatchObject({
        answers: { warmth: 4 },
        verdicts: [{ checkId: "judgment", questions: ["warmth"], verdict: "wrong" }],
      });

      const rejected = caseOf(runs.rejected.runId);
      expect(rejected).toMatchObject({
        action: "reject",
        rejectReason: "Two meetings' notes were merged into one list",
        changedFields: [],
      });
      expect(rejected.acceptedValues).toBeUndefined();
      expect(rejected.overrideReason).toBeUndefined();

      // The correction is stored as the person's own offer, citing the sources they named.
      const events = await ledger.events(runs.exhausted.runId);
      const theirs = events.filter(
        (event) => event.type === "offer_made" && event.by.kind === "person",
      );
      expect(theirs).toMatchObject([
        {
          by: { kind: "person", name: REVIEWER },
          sent: {
            values: { freightCents: 0, totalCents: 210000 },
            citations: {
              freightCents: [{ source: runs.exhausted.sources.get("po") }],
              totalCents: [{ source: runs.exhausted.sources.get("estimate"), at: "lines" }],
            },
          },
        },
      ]);
    } finally {
      ledger.close();
    }
  });
});
