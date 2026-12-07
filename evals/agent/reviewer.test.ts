import {
  type AgentEvalInput,
  casesOf,
  createLoop,
  defineFulfiller,
  type FulfillContext,
  MemoryLedger,
  type RecordedFinding,
  run,
  scoreCase,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { evalContract, readInputs } from "./contracts.ts";
import { passingJudgment, provenOffer } from "./proof.ts";
import { offerable, REVIEWER, reviewRun, verdictsOn } from "./reviewer.ts";

function inputOf(contract: string, id: string): AgentEvalInput {
  const found = readInputs(evalContract(contract)).find((input) => input.id === id);
  if (found === undefined) throw new Error(`No input ${contract} ${id}`);
  return found;
}

/** Runs an input to review with a fulfiller that makes every lookup and offers `values`. */
async function toReview(
  input: AgentEvalInput,
  change: AgentEvalInput["right"] = {},
  drop: string[] = [],
) {
  const { contract } = evalContract(input.contract);
  const proof = await provenOffer(contract, input, change);
  const values = Object.fromEntries(
    Object.entries(proof.offer.values).filter(([field]) => !drop.includes(field)),
  );
  const citations = Object.fromEntries(
    Object.entries(proof.offer.citations).filter(
      ([path]) => !drop.includes(path.split(".")[0] ?? ""),
    ),
  );
  const fulfiller = defineFulfiller({
    name: "scripted_offer",
    version: 1,
    source: import.meta.url,
    config: {},
    fulfill: async ({ lookup }: FulfillContext<unknown>) => {
      for (const call of proof.calls) await lookup(call.name, call.args);
      return { values, citations };
    },
  });
  const ledger = new MemoryLedger();
  const loop = createLoop({
    ledger,
    contracts: [contract],
    // The route rests on the checks alone, as each test expects it to.
    judgment: passingJudgment,
    now: () => "2026-12-01T09:00:00Z",
    newRunId: () => "run-1",
  });
  const outcome = await run(contract, input.input, fulfiller, { api: loop });
  expect(outcome.submit.result).toBe("review");
  const reviewed = await reviewRun(loop, contract, "run-1", {
    right: input.right,
    ...(input.unscoredParts !== undefined && { unscoredParts: input.unscoredParts }),
    ...(input.match !== undefined && { match: input.match }),
  });
  const events = await ledger.events("run-1");
  const review = events.find((event) => event.type === "reviewed");
  const labeled = casesOf(events).find((one) => one.reviewSeq === reviewed.reviewSeq);
  if (labeled === undefined) throw new Error("No case");
  const score = scoreCase(contract, labeled, input.right, {
    ...(input.unscoredParts !== undefined && { unscoredParts: input.unscoredParts }),
    ...(input.match !== undefined && { match: input.match }),
  });
  return { reviewed, review, score, events, view: await loop.getRun("run-1") };
}

const flag = (checkId: string, ...path: string[]): RecordedFinding => ({
  checkId,
  checkKind: "contract",
  severity: "flag",
  path,
  message: "flagged",
});

describe("verdictsOn", () => {
  const known = { right: { total: 10, items: [] }, unscoredParts: ["items.task"] };

  it("calls a flag right when it flags a wrong field, and wrong when the field was right", () => {
    expect(verdictsOn([flag("big_total", "total")], known, ["total"])).toEqual([
      { checkId: "big_total", path: ["total"], verdict: "right" },
    ]);
    expect(verdictsOn([flag("big_total", "total")], known, [])).toEqual([
      { checkId: "big_total", path: ["total"], verdict: "wrong" },
    ]);
  });

  it("gives no verdict on a flag only at unscored fields or parts, and one per flag", () => {
    expect(verdictsOn([flag("tone", "letter"), flag("vague", "items.0.task")], known, [])).toEqual(
      [],
    );
    expect(
      verdictsOn([flag("big_total", "total"), flag("big_total", "total")], known, []),
    ).toHaveLength(1);
  });
});

describe("reviewRun", () => {
  it("approves right values, and calls a flag on them wrong", async () => {
    const { reviewed, review, score, view } = await toReview(
      inputOf("invoice_from_po", "job-001-closing"),
    );
    expect(reviewed.action).toBe("approve");
    expect(view.status).toBe("settled");
    expect(review).toMatchObject({
      action: "approve",
      by: REVIEWER,
      verdicts: [
        expect.objectContaining({ checkId: "closing_leaves_po_unbilled", verdict: "wrong" }),
      ],
    });
    expect(score.cell).toBe("false_alarm");
  });

  it("approves a meeting's items worded its own way, since task and quote go unscored", async () => {
    const input = inputOf("meeting_action_items", "mtg-001");
    const { reviewed, score } = await toReview(input);
    expect(reviewed.action).toBe("approve");
    expect(score.cell).toBe("good");
    expect(score.unscored).toEqual(["items.quote", "items.task"]);
  });

  it("approves an invoice's lines in another order, since lines pair by description", async () => {
    const input = inputOf("invoice_from_po", "job-007-first");
    const lines = input.right.lines;
    if (!Array.isArray(lines)) throw new Error("No lines");
    const { reviewed, score } = await toReview(input, { lines: lines.toReversed() });
    expect(reviewed.action).toBe("approve");
    expect(score).toMatchObject({ cell: "good", wrongFields: [] });
  });

  it("corrects a meeting missing an item, leaving out the places items pair by", async () => {
    const input = inputOf("meeting_action_items", "mtg-001");
    const items = offerable(input.right, input.match).items;
    if (!Array.isArray(items)) throw new Error("No items");
    const { reviewed, review, score } = await toReview(input, { items: items.slice(1) });
    expect(reviewed.action).toBe("correct");
    expect(score).toMatchObject({ wrongFields: ["items"] });
    expect(review).toMatchObject({ changes: [{ field: "items", after: items }] });
  });

  it("corrects a wrong value to the right one, citing where it came from", async () => {
    const input = inputOf("invoice_from_po", "job-004-first");
    const { reviewed, review, score, events, view } = await toReview(input, { freightCents: 999 });
    expect(reviewed.action).toBe("correct");
    expect(view.status).toBe("settled");
    expect(review).toMatchObject({ action: "correct", by: REVIEWER });
    // The total the blocker stood on is re-cited with its right value, which it already had.
    expect(review).toMatchObject({
      changes: [
        { field: "freightCents", before: 999, after: input.right.freightCents },
        { field: "totalCents", before: input.right.totalCents, after: input.right.totalCents },
      ],
    });
    // The correction's offer cites the value to the lookup results it came from.
    const sent = events.findLast((event) => event.type === "offer_made");
    expect(sent?.type === "offer_made" && sent.sent.citations.freightCents?.length).toBeGreaterThan(
      0,
    );
    expect(sent?.type === "offer_made" && sent.validation.findings).toEqual([]);
    expect(score.wrongFields).toContain("freightCents");
  });

  it("settles over a blocker that stands at an unscored field, saying why", async () => {
    const input = inputOf("donor_thank_you", "gift-001");
    const { reviewed, review, view } = await toReview(input, {}, ["letter"]);
    expect(reviewed.action).toBe("correct");
    expect(view.status).toBe("settled");
    expect(review).toMatchObject({
      override: { reason: expect.stringContaining("missing letter") },
    });
  });
});
