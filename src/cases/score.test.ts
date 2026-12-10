import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, list } from "../contract/index.ts";
import { type LabeledCase, labeledCaseSchema } from "../ledger/index.ts";
import { judgeCase, scoreCase } from "./score.ts";

const contract = defineContract({
  name: "toy_quote",
  version: 1,
  source: import.meta.url,
  description: "A quote for one job.",
  input: z.object({ jobId: z.string() }),
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int().nonnegative()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "total_is_round",
      severity: "blocker",
      covers: ["total"],
      run: (v) => (v.total % 100 === 0 ? [] : [{ path: "total", message: "Round to 100" }]),
    },
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Too long" }]),
    },
    {
      id: "note_mentions_customer",
      severity: "info",
      covers: ["note", "customer"],
      run: (v) =>
        v.note.includes(v.customer) ? [] : [{ path: "note", message: "Doesn't name them" }],
    },
  ],
});

const right = { customer: "Customer 1", total: 300 };

/** A case approved by the known-values reviewer, the agent having offered `values`. */
function caseOf(values: Record<string, unknown>): LabeledCase {
  return labeledCaseSchema.parse({
    runId: "run-001",
    population: "toy_quote@1",
    contract: { name: "toy_quote", version: 1 },
    input: { jobId: "job-001" },
    startedAt: "2026-03-01T09:00:00Z",
    lookups: [
      {
        lookup: "get_job",
        args: { jobId: "job-001" },
        result: {
          ok: true,
          sourceId: "s1",
          content: { customer: "Customer 1" },
          contentHash: "0".repeat(64),
        },
      },
      { lookup: "get_job", args: { jobId: "job-404" }, result: { ok: false, error: "No job" } },
    ],
    reviewSeq: 4,
    reviewedAt: "2026-03-01T09:05:00Z",
    agentOfferSeq: 3,
    agentValues: values,
    agentCitations: {
      customer: [{ source: "s1", at: "customer" }],
      total: [{ source: "s1" }],
      note: [{ source: "n1" }],
    },
    supplied: [{ sourceId: "n1", content: "Quoted by phone." }],
    changedFields: [],
    action: "approve",
    reviewer: { kind: "automated", name: "known-values" },
    verdicts: [],
    changes: [],
  });
}

describe("judging a case again", () => {
  it("validates the agent's offer against the lookups and text the case recorded", () => {
    const validation = judgeCase(
      contract,
      caseOf({ customer: "Customer 1", total: 300, note: "Hi" }),
    );
    expect(validation.outcome).toBe("valid");
    expect(validation.findings.map((finding) => finding.checkId)).toEqual([
      "note_mentions_customer",
    ]);
  });

  it("blocks an extracted value the recorded source doesn't hold", () => {
    const validation = judgeCase(
      contract,
      caseOf({ customer: "Customer 2", total: 300, note: "" }),
    );
    expect(validation.outcome).toBe("invalid");
    expect(validation.findings[0]?.path).toEqual(["customer"]);
  });

  it("refuses a case of another contract", () => {
    const other = { ...caseOf({}), contract: { name: "toy_other", version: 1 } };
    expect(() => judgeCase(contract, other)).toThrow(/fills toy_other, not toy_quote/);
  });

  describe("with a judgment", () => {
    const judged = defineContract({
      ...contract,
      judgment: {
        model: { provider: "anthropic", id: "model-a" },
        questions: {
          noteFits: { ask: "Does the note fit?", covers: ["note"], answer: z.boolean() },
        },
        judge: (answers) =>
          answers.noteFits
            ? []
            : [{ severity: "flag", questions: ["noteFits"], path: "note", message: "Odd note." }],
      },
    });
    const clean = caseOf({ customer: "Customer 1", total: 300, note: "For Customer 1" });

    it("judges with the answers recorded for the request's key", () => {
      const keys: string[] = [];
      const validation = judgeCase(judged, clean, {
        answers: (key) => {
          keys.push(key);
          return { noteFits: false };
        },
      });
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
      expect(validation.unanswered).toBe(false);
      expect(validation.findings.map((f) => [f.checkId, f.questions])).toEqual([
        ["judgment", ["noteFits"]],
      ]);
    });

    it("marks a case unanswered when its judgment found no answers", () => {
      const validation = judgeCase(judged, clean, { answers: () => undefined });
      expect(validation.unanswered).toBe(true);
      expect(validation.findings).toEqual([]);
      expect(judgeCase(judged, clean).unanswered).toBe(true);
    });

    it("scores a judgment flag at free text apart from the cell, given the answers", () => {
      const answers = () => ({ noteFits: false });
      const score = scoreCase(judged, clean, right, { answers });
      expect(score.cell).toBe("good");
      expect(score.unscoredObjections.map((f) => [f.checkId, f.path])).toEqual([
        ["judgment", ["note"]],
      ]);
      expect(scoreCase(judged, clean, right).unscoredObjections).toEqual([]);
    });

    it("needs no answers for an offer a blocker stopped", () => {
      const blocked = caseOf({ customer: "Customer 1", total: 301, note: "For Customer 1" });
      const validation = judgeCase(judged, blocked);
      expect(validation.unanswered).toBe(false);
      expect(validation.outcome).toBe("invalid");
    });
  });
});

describe("the four cells", () => {
  const note = "For Customer 1";

  it("is good when the checks pass right values, leaving free text unscored", () => {
    const score = scoreCase(contract, caseOf({ ...right, note }), right);
    expect(score).toMatchObject({ cell: "good", checksPass: true, valueRight: true });
    expect(score.wrongFields).toEqual([]);
    expect(score.unscored).toEqual(["note"]);
  });

  it("scores a wrong value the checks pass as passed the checks, still wrong", () => {
    const score = scoreCase(contract, caseOf({ ...right, total: 400, note }), right);
    expect(score).toMatchObject({ cell: "wrong_but_valid", wrongFields: ["total"] });
  });

  it("is a false alarm when a check objects to a right scored value", () => {
    // A total that isn't a round hundred is right for this input, and the rounding check blocks it.
    const odd = { ...right, total: 1050 };
    const score = scoreCase(contract, caseOf({ ...odd, note }), odd);
    expect(score.cell).toBe("false_alarm");
    expect(score.objections.map((finding) => finding.checkId)).toEqual(["total_is_round"]);
  });

  it("is caught when the checks object to a wrong value", () => {
    expect(scoreCase(contract, caseOf({ ...right, total: 310, note }), right).cell).toBe("caught");
  });

  it("leaves a finding or a gap only at an unscored field out of the cell", () => {
    const flagged = scoreCase(
      contract,
      caseOf({ ...right, note: `${note}, see you soon!` }),
      right,
    );
    expect(flagged).toMatchObject({ cell: "good", objections: [] });
    // Kept on its own, so the check still shows its work where no right value can judge it.
    expect(flagged.unscoredObjections.map((finding) => finding.checkId)).toEqual(["note_is_short"]);
    const gap = scoreCase(contract, caseOf({ ...right }), right);
    expect(gap).toMatchObject({ cell: "good", missing: ["note"], wrongFields: [] });
  });

  it("counts a finding outside every field as an objection, since it's about the whole offer", () => {
    // Citations offered among the values: the schema refuses a value no field holds.
    const misplaced = caseOf({ ...right, note, citations: {} });
    const score = scoreCase(contract, misplaced, right);
    expect(score).toMatchObject({ cell: "false_alarm", checksPass: false });
    expect(score.objections.map((finding) => [finding.checkId, finding.path])).toEqual([
      ["schema", ["citations"]],
    ]);
    expect(score.unscoredObjections).toEqual([]);
  });

  it("counts a scored field left out as wrong and as an objection", () => {
    const { total: _, ...partial } = right;
    const score = scoreCase(contract, caseOf({ ...partial, note }), right);
    expect(score).toMatchObject({ cell: "caught", wrongFields: ["total"], missing: ["total"] });
  });
});

describe("scoring a list on some of its parts", () => {
  const meeting = defineContract({
    name: "toy_meeting",
    version: 1,
    source: import.meta.url,
    description: "Action items.",
    input: z.object({ meetingId: z.string() }),
    fields: {
      items: list({
        owner: derived(z.string()),
        task: derived(z.string()),
        due: derived(z.iso.date().optional()),
      }),
    },
    checks: [
      {
        id: "task_is_short",
        severity: "flag",
        covers: ["items"],
        run: (v) =>
          v.items.flatMap((item, i) =>
            item.task.length <= 20 ? [] : [{ path: `items.${i}.task`, message: "Too long" }],
          ),
      },
      {
        id: "has_items",
        severity: "flag",
        covers: ["items"],
        run: (v) => (v.items.length > 0 ? [] : [{ path: "items", message: "No items" }]),
      },
    ],
  });
  const right = {
    items: [
      { owner: "Alpha", due: "2026-03-06" },
      { owner: "Bravo", task: "Any wording" },
    ],
  };
  const parts = ["items.task"];
  // Every item cites the agent's own note, so the built-ins pass and only the contract checks speak.
  const meetingCase = (items: Record<string, string>[]): LabeledCase => ({
    ...caseOf({}),
    contract: { name: "toy_meeting", version: 1 },
    input: { meetingId: "mtg-001" },
    agentValues: { items },
    agentCitations: { items: [{ source: "n1" }] },
  });

  it("matches items on their scored parts in any order, whatever the task says", () => {
    const agent = [
      { owner: "Bravo", task: "Book the venue for the offsite next spring" },
      { owner: "Alpha", task: "Send the plan", due: "2026-03-06" },
    ];
    const score = scoreCase(meeting, meetingCase(agent), right, { unscoredParts: parts });
    expect(score).toMatchObject({ cell: "good", wrongFields: [], unscored: ["items.task"] });
  });

  it("is wrong when an item's owner or due date differs, or an item is missing", () => {
    const wrongDue = [
      { owner: "Alpha", task: "x", due: "2026-03-07" },
      { owner: "Bravo", task: "y" },
    ];
    expect(
      scoreCase(meeting, meetingCase(wrongDue), right, { unscoredParts: parts }).wrongFields,
    ).toEqual(["items"]);
    const short = [{ owner: "Alpha", task: "x", due: "2026-03-06" }];
    expect(scoreCase(meeting, meetingCase(short), right, { unscoredParts: parts }).cell).toBe(
      "wrong_but_valid",
    );
  });

  it("counts objections at the scored list but not at its unscored parts", () => {
    const none = scoreCase(meeting, meetingCase([]), right, { unscoredParts: parts });
    expect(none).toMatchObject({ cell: "caught", objections: [{ checkId: "has_items" }] });
  });

  it("refuses a part that isn't one of a scored list's parts", () => {
    expect(() =>
      scoreCase(meeting, meetingCase([]), right, { unscoredParts: ["items.topic"] }),
    ).toThrow(/"items.topic" isn't a part of a list field of toy_meeting/);
    expect(() => scoreCase(meeting, meetingCase([]), {}, { unscoredParts: parts })).toThrow(
      /which the right values don't score/,
    );
  });
});

describe("pairing a list's items by a part", () => {
  const invoice = defineContract({
    name: "toy_invoice",
    version: 1,
    source: import.meta.url,
    description: "Invoice lines.",
    input: z.object({ jobId: z.string() }),
    fields: {
      lines: list({ description: derived(z.string()), quantity: derived(z.number().int()) }),
    },
    checks: [],
  });
  const right = {
    lines: [
      { description: "Steel shelving unit", quantity: 4 },
      { description: "Anchor bolt kit", quantity: 4 },
    ],
  };
  const match = { lines: { by: "part", part: "description" } } as const;
  const invoiceCase = (lines: unknown[]): LabeledCase => ({
    ...caseOf({}),
    contract: { name: "toy_invoice", version: 1 },
    agentValues: { lines } as LabeledCase["agentValues"],
    agentCitations: { lines: [{ source: "n1" }] },
  });
  const wrong = (lines: unknown[]) =>
    scoreCase(invoice, invoiceCase(lines), right, { match }).wrongFields;

  it("pairs lines by description in any order, then compares their other parts", () => {
    expect(wrong([...right.lines].reverse())).toEqual([]);
    const fewer = [{ description: "Steel shelving unit", quantity: 3 }, right.lines[1]];
    expect(wrong(fewer)).toEqual(["lines"]);
  });

  it("is wrong when a line pairs with nothing, on either side", () => {
    const shortened = [{ description: "Steel shelving", quantity: 4 }, right.lines[1]];
    expect(wrong(shortened)).toEqual(["lines"]);
    expect(wrong([right.lines[0]])).toEqual(["lines"]);
    expect(wrong([...right.lines, right.lines[0]])).toEqual(["lines"]);
  });

  it("compares in order without a match rule", () => {
    expect(scoreCase(invoice, invoiceCase([...right.lines].reverse()), right).wrongFields).toEqual([
      "lines",
    ]);
  });

  it("refuses to pair by a part the list doesn't have or leaves unscored", () => {
    const by = (part: string) => ({ lines: { by: "part", part } as const });
    expect(() => scoreCase(invoice, invoiceCase([]), right, { match: by("sku") })).toThrow(
      /pairs by "sku", which isn't one of its parts/,
    );
    expect(() =>
      scoreCase(invoice, invoiceCase([]), right, {
        match: by("description"),
        unscoredParts: ["lines.description"],
      }),
    ).toThrow(/pairs by "description", which is unscored/);
  });
});

describe("pairing a list's items by where a part is cited", () => {
  const meeting = defineContract({
    name: "toy_minutes",
    version: 1,
    source: import.meta.url,
    description: "Action items.",
    input: z.object({ meetingId: z.string() }),
    fields: {
      items: list({ owner: derived(z.string()), quote: extracted(z.string()) }),
    },
    checks: [],
  });
  const transcript = {
    lines: [
      { speaker: "Alpha", text: "Bravo, please send the plan by Friday." },
      { speaker: "Bravo", text: "Will do." },
      { speaker: "Charlie", text: "I'll book the room." },
    ],
  };
  const right = {
    items: [
      { owner: "Bravo", at: ["lines.0", "lines.1"] },
      { owner: "Charlie", at: ["lines.2"] },
    ],
  };
  const options = {
    match: { items: { by: "cited", part: "quote", lookup: "get_transcript" } },
    unscoredParts: ["items.quote"],
  } as const;
  /** Each item's quote cites the line named in `cites`, as `lines.N.text`. */
  const minutesCase = (items: { owner: string; quote: string; cites: number }[]): LabeledCase => ({
    ...caseOf({}),
    contract: { name: "toy_minutes", version: 1 },
    input: { meetingId: "mtg-001" },
    lookups: [
      {
        lookup: "get_transcript",
        args: { meetingId: "mtg-001" },
        result: { ok: true, sourceId: "t1", content: transcript, contentHash: "0".repeat(64) },
      },
    ],
    agentValues: { items: items.map(({ owner, quote }) => ({ owner, quote })) },
    agentCitations: Object.fromEntries(
      items.flatMap(({ cites }, i) => [
        [`items.${i}.quote`, [{ source: "t1", at: `lines.${cites}.text` }]],
        [`items.${i}.owner`, [{ source: "n1" }]],
      ]),
    ),
  });
  const wrong = (items: Parameters<typeof minutesCase>[0]) =>
    scoreCase(meeting, minutesCase(items), right, options).wrongFields;

  it("pairs an item with the right one whose lines its quote is cited in, in any order", () => {
    expect(
      wrong([
        { owner: "Charlie", quote: "book the room", cites: 2 },
        { owner: "Bravo", quote: "Will do.", cites: 1 },
      ]),
    ).toEqual([]);
  });

  it("is wrong when a paired item's owner differs", () => {
    expect(
      wrong([
        { owner: "Alpha", quote: "send the plan", cites: 0 },
        { owner: "Charlie", quote: "book the room", cites: 2 },
      ]),
    ).toEqual(["items"]);
  });

  it("doesn't pair an item whose quote isn't in its cited line, or is cited outside the lines", () => {
    // The owners are right, so only the pairing can make these wrong: an invented task scores
    // as wrong even with the right person on it.
    const invented = [
      { owner: "Bravo", quote: "order the chairs", cites: 0 },
      { owner: "Charlie", quote: "book the room", cites: 2 },
    ];
    expect(wrong(invented)).toEqual(["items"]);
    const elsewhere = [
      { owner: "Bravo", quote: "I'll book the room.", cites: 2 },
      { owner: "Charlie", quote: "book the room", cites: 2 },
    ];
    expect(wrong(elsewhere)).toEqual(["items"]);
  });

  it("is wrong when an item is left over on either side", () => {
    expect(wrong([{ owner: "Charlie", quote: "book the room", cites: 2 }])).toEqual(["items"]);
  });

  it("refuses right items that name no places to pair by", () => {
    const unplaced = { items: [{ owner: "Bravo" }] };
    expect(() => scoreCase(meeting, minutesCase([]), unplaced, options)).toThrow(
      /Right items.0 names no places in "at" to pair by/,
    );
  });
});
