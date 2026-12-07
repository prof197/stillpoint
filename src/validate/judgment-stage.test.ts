import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  extracted,
  type RunContext,
} from "../contract/index.ts";
import { coverage } from "./coverage.ts";
import { judgmentStage } from "./judgment-stage.ts";
import { validate } from "./validate.ts";

const questions = {
  thanks: { ask: "Does it thank the person?", covers: ["note"], answer: z.boolean() },
  register: {
    ask: "How formal is it?",
    covers: ["note"],
    answer: z.enum(["formal", "warm", "cold"]),
    revise: true,
  },
  named: { ask: "Is the person named?", covers: ["person", "note"], answer: z.boolean() },
} as const;

const base = {
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "A short note to a named person.",
  input: z.object({ id: z.string() }),
  fields: {
    person: extracted(z.string()),
    amount: derived(z.number().positive()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "amount_small",
      severity: "blocker",
      covers: ["amount"],
      run: (v: { amount: number }) =>
        v.amount < 1000 ? [] : [{ path: "amount", message: "Too large." }],
    },
  ],
  judgment: {
    model: { provider: "anthropic", id: "model-a" },
    questions,
    judge: (answers: { thanks: boolean; register: string; named: boolean }) => [
      ...(answers.thanks
        ? []
        : [
            {
              severity: "flag" as const,
              questions: ["thanks" as const],
              path: "note",
              message: "No thanks.",
            },
          ]),
      ...(answers.register === "cold"
        ? [
            {
              severity: "flag" as const,
              questions: ["register" as const],
              path: "note",
              message: "Cold.",
            },
          ]
        : []),
      ...(answers.named
        ? []
        : [
            {
              severity: "info" as const,
              questions: ["named" as const],
              path: ["person", "note"],
              message: "Unnamed.",
            },
          ]),
    ],
  },
} as const;

const contract = defineContract(base);
const values = { person: "Ann Example", amount: 100, note: "Thank you, Ann." };
const good = { thanks: true, register: "warm", named: true };

// Judges written loosely, so the stage's guards against a broken judge can be reached.
const judging = (judge: (...args: never[]) => unknown): AnyContract =>
  defineContract({
    ...base,
    judgment: { ...base.judgment, judge },
  } as unknown as Parameters<typeof defineContract>[0]);

describe("the judgment stage", () => {
  it("reports nothing when the answers satisfy the judge", () => {
    expect(judgmentStage(contract, values, good)).toEqual([]);
  });

  it("records each finding under the judgment, naming its questions", () => {
    expect(
      judgmentStage(contract, values, { thanks: false, register: "cold", named: false }),
    ).toEqual([
      {
        checkId: "judgment",
        checkKind: "judgment",
        severity: "flag",
        path: ["note"],
        message: "No thanks.",
        questions: ["thanks"],
      },
      {
        checkId: "judgment",
        checkKind: "judgment",
        severity: "flag",
        path: ["note"],
        message: "Cold.",
        questions: ["register"],
        revise: true,
      },
      {
        checkId: "judgment",
        checkKind: "judgment",
        severity: "info",
        path: ["person", "note"],
        message: "Unnamed.",
        questions: ["named"],
      },
    ]);
  });

  it("lets the agent revise only when every question a flag names allows it", () => {
    const both = judging(() => [
      { severity: "flag", questions: ["register", "thanks"], path: "note", message: "Both." },
      { severity: "info", questions: ["register"], path: "note", message: "Info." },
    ]);
    expect(judgmentStage(both, values, good).map((f) => f.revise)).toEqual([undefined, undefined]);
  });

  it.each([
    ["is missing", { thanks: true, named: true }, ["note"]],
    ["isn't one of the choices", { ...good, register: "chilly" }, ["note"]],
    ["has the wrong type", { ...good, named: "yes" }, ["person", "note"]],
  ])("flags the question's fields when an answer %s", (_, answers, path) => {
    const [finding, ...rest] = judgmentStage(contract, values, answers);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ checkId: "judgment", severity: "flag", path });
    expect(finding?.questions).toBeUndefined();
    expect(finding?.message).toMatch(/didn't parse/);
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("boom");
      },
      /threw: boom/,
    ],
    ["returns something else", () => "fine", /something other than a list/],
    [
      "reports a blocker",
      () => [{ severity: "blocker", questions: ["thanks"], path: "note", message: "No." }],
      /reported a blocker; a judgment reports flags or info/,
    ],
    [
      "names no question",
      () => [{ severity: "flag", questions: [], path: "note", message: "No." }],
      /names no question/,
    ],
    [
      "names an unknown question",
      () => [{ severity: "flag", questions: ["tone"], path: "note", message: "No." }],
      /"tone", not one of its questions/,
    ],
    [
      "reports outside its questions' fields",
      () => [{ severity: "flag", questions: ["thanks"], path: "person", message: "No." }],
      /at "person", outside the fields its questions cover/,
    ],
    [
      "reports at no path",
      () => [{ severity: "flag", questions: ["thanks"], path: [], message: "No." }],
      /at no path/,
    ],
  ])("turns a judge that %s into a flag, never a blocker", (_, judge, message) => {
    const [finding] = judgmentStage(judging(judge), values, good);
    expect(finding).toMatchObject({ checkId: "judgment", checkKind: "judgment", severity: "flag" });
    expect(finding?.revise).toBeUndefined();
    expect(finding?.message).toMatch(message);
  });

  it("reports nothing for a contract with no judgment", () => {
    const { judgment: _, ...plain } = base;
    expect(judgmentStage(defineContract(plain), values, good)).toEqual([]);
  });
});

describe("validate with a judgment", () => {
  const citations = {
    person: [{ source: "s1", at: "name" }],
    amount: [{ source: "s1" }],
    note: [{ source: "s1" }],
  };
  const run: RunContext = {
    input: { id: "n-001" },
    startedAt: "2026-01-01T00:00:00.000Z",
    sources: [
      {
        id: "s1",
        kind: "lookup",
        lookup: "get_person",
        args: {},
        content: { name: "Ann Example" },
      },
    ],
  };
  const cold = { ...good, register: "cold" };

  it("judges only when answers are given", () => {
    expect(validate(contract, { values, citations }, run).findings).toEqual([]);
    const judged = validate(contract, { values, citations }, { ...run, answers: cold });
    expect(judged.outcome).toBe("valid");
    expect(judged.findings.map((f) => f.checkId)).toEqual(["judgment"]);
  });

  it("doesn't judge an offer a blocker stopped or one missing a field", () => {
    const blocked = validate(
      contract,
      { values: { ...values, amount: 5000 }, citations },
      { ...run, answers: cold },
    );
    expect(blocked.findings.map((f) => f.checkId)).toEqual(["amount_small"]);
    const { note: _, ...partial } = values;
    const missing = validate(contract, { values: partial, citations }, { ...run, answers: cold });
    expect(missing.findings).toEqual([]);
    expect(missing.missing).toEqual(["note"]);
  });

  it("reports the judged fields apart from the unchecked ones", () => {
    expect(coverage(contract)).toEqual({
      fields: {
        person: ["extracted_matches_source"],
        amount: ["amount_small"],
        note: [],
      },
      unchecked: [],
      judged: ["person", "note"],
    });
    const { judgment: _, ...plain } = base;
    expect(coverage(defineContract(plain)).unchecked).toEqual(["note"]);
    expect(validate(contract, { values, citations }, run)).toMatchObject({
      unchecked: [],
      judged: ["person", "note"],
    });
  });
});
