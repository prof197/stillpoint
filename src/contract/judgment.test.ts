import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  answerKindOf,
  answersAgree,
  defineContract,
  derived,
  describeAnswer,
  extracted,
  judgedFields,
  judgmentRequest,
  type RunContext,
} from "./index.ts";

const toneQuestions = {
  thanksThePerson: {
    ask: "Does the note thank the person by name?",
    covers: ["note"],
    answer: z.boolean(),
  },
  register: {
    ask: "How formal is the note?",
    covers: ["note"],
    answer: z.enum(["formal", "warm", "casual"]),
    revise: true,
  },
} as const;

const base = {
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "A short note to a named person.",
  input: z.object({ id: z.string() }),
  fields: {
    person: extracted(z.string()),
    amount: derived(z.number()),
    note: derived(z.string()),
  },
  checks: [],
  judgment: {
    model: { provider: "anthropic", id: "model-a" },
    questions: toneQuestions,
    judge: () => [],
  },
} as const;

// Runtime validation exists for JavaScript callers, so these tests go around the types.
const defineLoosely = (overrides: Record<string, unknown>) =>
  defineContract({ ...base, ...overrides } as unknown as Parameters<typeof defineContract>[0]);
const withJudgment = (overrides: Record<string, unknown>) =>
  defineLoosely({ judgment: { ...base.judgment, ...overrides } });
const withQuestion = (overrides: Record<string, unknown>) =>
  withJudgment({ questions: { only: { ...toneQuestions.thanksThePerson, ...overrides } } });

describe("a contract's judgment", () => {
  it("types the judge's answers by each question's schema", () => {
    defineContract({
      ...base,
      judgment: {
        ...base.judgment,
        judge(answers, values) {
          expectTypeOf(answers.thanksThePerson).toEqualTypeOf<boolean>();
          expectTypeOf(answers.register).toEqualTypeOf<"formal" | "warm" | "casual">();
          expectTypeOf(values.amount).toEqualTypeOf<number>();
          return answers.thanksThePerson
            ? []
            : [{ severity: "flag", questions: ["thanksThePerson"], path: "note", message: "x" }];
        },
      },
    });
  });

  it("is optional", () => {
    const { judgment: _, ...plain } = base;
    expect(defineContract(plain).judgment).toBeUndefined();
  });

  it.each([
    ["no pinned model", { model: undefined }, /pin a model/],
    ["a model with no id", { model: { provider: "anthropic", id: "" } }, /pin a model/],
    ["no questions", { questions: {} }, /asks no question/],
    ["no judge", { judge: undefined }, /needs a judge/],
  ])("refuses a judgment with %s", (_, overrides, message) => {
    expect(() => withJudgment(overrides)).toThrow(message);
  });

  it.each([
    ["an empty ask", { ask: " " }, /must ask something/],
    ["a free-text answer", { answer: z.string() }, /yes or no, or from a list/],
    ["a number answer", { answer: z.number() }, /yes or no, or from a list/],
    ["no covers", { covers: [] }, /covers no field/],
    ["covers naming an unknown field", { covers: ["nothing"] }, /"nothing", which is not a field/],
    ["revise that isn't a boolean", { revise: "yes" }, /revise to true or false/],
  ])("refuses a question with %s", (_, overrides, message) => {
    expect(() => withQuestion(overrides)).toThrow(message);
  });

  it("takes camel or snake case question ids, and refuses others", () => {
    expect(() => withJudgment({ questions: { reads_warm: toneQuestions.register } })).not.toThrow();
    expect(() => withJudgment({ questions: { "reads warm": toneQuestions.register } })).toThrow(
      /must be an identifier/,
    );
  });

  it("reserves the judgment's check id and lets only a flag revise", () => {
    const check = { id: "judgment", severity: "flag", covers: ["note"], run: () => [] };
    expect(() => defineLoosely({ checks: [check] })).toThrow(/reserved for the judgment/);
    for (const severity of ["blocker", "info"]) {
      expect(() =>
        defineLoosely({ checks: [{ ...check, id: "tone", severity, revise: true }] }),
      ).toThrow(/only a flag can let the agent revise/);
    }
    expect(() => defineLoosely({ checks: [{ ...check, id: "tone", revise: "yes" }] })).toThrow(
      /revise to true or false/,
    );
    expect(() => defineLoosely({ checks: [{ ...check, id: "tone", revise: true }] })).not.toThrow();
  });

  it("judges the fields its questions cover, in contract order", () => {
    const contract = withJudgment({
      questions: {
        a: { ...toneQuestions.thanksThePerson, covers: ["note", "person"] },
      },
    });
    expect(judgedFields(contract)).toEqual(["person", "note"]);
    const { judgment: _, ...plain } = base;
    expect(judgedFields(defineContract(plain))).toEqual([]);
  });
});

describe("judgmentRequest", () => {
  const contract = defineContract(base);
  const run: Pick<RunContext, "sources"> = {
    sources: [
      { id: "s1", kind: "lookup", lookup: "get_person", args: { id: "p-001" }, content: { n: 1 } },
      { id: "s2", kind: "supplied", content: "Notes on the gift." },
      { id: "s3", kind: "lookup", lookup: "get_gift", args: { id: "g-001" }, content: { c: 2 } },
    ],
  };
  const draft = {
    values: { person: "Ann Example", amount: 100, note: "Thank you, Ann." },
    citations: {
      person: [{ source: "s1", at: "n" }],
      note: [{ source: "s2" }, { source: "s3" }],
      amount: [{ source: "s3" }],
    },
  };

  it("shows the model the questions, the judged values and the sources they cite", () => {
    const request = judgmentRequest(contract, draft, run);
    expect(request.model).toEqual({ provider: "anthropic", id: "model-a" });
    expect(request.values).toEqual({ note: "Thank you, Ann." });
    expect(request.sources).toEqual([
      { kind: "supplied", content: "Notes on the gift." },
      { kind: "lookup", lookup: "get_gift", content: { c: 2 } },
    ]);
    expect(request.questions).toEqual([
      {
        id: "thanksThePerson",
        ask: "Does the note thank the person by name?",
        answer: { type: "boolean" },
      },
      {
        id: "register",
        ask: "How formal is the note?",
        answer: { type: "string", enum: ["formal", "warm", "casual"] },
      },
    ]);
  });

  it("keeps its key when only unjudged values or their citations change", () => {
    const { key } = judgmentRequest(contract, draft, run);
    const elsewhere = {
      values: { ...draft.values, person: "Bo Example", amount: 200 },
      citations: { ...draft.citations, person: [{ source: "s3" }] },
    };
    expect(judgmentRequest(contract, elsewhere, run).key).toBe(key);
    const reordered = { values: draft.values, citations: { note: draft.citations.note } };
    expect(judgmentRequest(contract, reordered, run).key).toBe(key);
  });

  it("keeps its key across a version, and changes it with the model, a question or a value", () => {
    const { key } = judgmentRequest(contract, draft, run);
    expect(judgmentRequest(defineContract({ ...base, version: 2 }), draft, run).key).toBe(key);
    const changed = [
      defineContract({
        ...base,
        judgment: { ...base.judgment, model: { provider: "anthropic", id: "model-b" } },
      }),
      withQuestion({ ask: "Is the note kind?" }),
    ].map((other) => judgmentRequest(other, draft, run).key);
    const note = { ...draft, values: { ...draft.values, note: "Thanks." } };
    changed.push(judgmentRequest(contract, note, run).key);
    expect(new Set([key, ...changed]).size).toBe(4);
  });

  it("shows an upstream source by its dependency, and keys it alike whichever run gave it", () => {
    const upstreamFrom = (runId: string): Pick<RunContext, "sources"> => ({
      sources: [
        { id: "u1", kind: "upstream", dependency: "gift", runId, content: { n: 1 } },
        ...run.sources,
      ],
    });
    const cited = { ...draft, citations: { ...draft.citations, note: [{ source: "u1" }] } };
    const request = judgmentRequest(contract, cited, upstreamFrom("run-001"));
    expect(request.sources).toEqual([{ kind: "upstream", dependency: "gift", content: { n: 1 } }]);
    expect(judgmentRequest(contract, cited, upstreamFrom("run-002")).key).toBe(request.key);
  });

  it("refuses a contract with no judgment", () => {
    const { judgment: _, ...plain } = base;
    expect(() => judgmentRequest(defineContract(plain), draft, run)).toThrow(/no judgment/);
  });
});

describe("answer kinds", () => {
  const choice = z.enum(["formal", "warm", "casual"]);

  it("recognizes yes or no and a list of choices, and nothing else yet", () => {
    expect(answerKindOf(z.boolean())).toBe("yes_no");
    expect(answerKindOf(choice)).toBe("choice");
    for (const other of [z.string(), z.number().int().min(1).max(5), z.literal(true), undefined]) {
      expect(answerKindOf(other)).toBeUndefined();
    }
  });

  it("names the answers a person may give", () => {
    expect(describeAnswer(z.boolean())).toBe("yes / no");
    expect(describeAnswer(choice)).toBe("formal / warm / casual");
  });

  it("agrees on equal answers the question takes, and never on one it doesn't", () => {
    expect(answersAgree(z.boolean(), false, false)).toBe(true);
    expect(answersAgree(z.boolean(), true, false)).toBe(false);
    expect(answersAgree(choice, "warm", "warm")).toBe(true);
    expect(answersAgree(choice, "warm", "formal")).toBe(false);
    expect(answersAgree(choice, "chilly", "chilly")).toBe(false);
    expect(answersAgree(z.boolean(), "yes", "yes")).toBe(false);
  });
});
