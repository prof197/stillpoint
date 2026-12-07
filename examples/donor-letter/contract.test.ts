import { readdirSync, readFileSync } from "node:fs";
import {
  agentViewHash,
  BUILTIN_CHECK_IDS,
  createCheckContext,
  findingPaths,
  fixtureSchema,
  goldenOfferSchema,
  JUDGMENT_CHECK_ID,
  judgedFields,
  type Questions,
  runFromFixture,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract, NO_SLACK_FROM_CENTS } from "./contract.ts";
import { gifts } from "./data.ts";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";
import { contract as version1 } from "./v1/contract.ts";

const here = new URL(".", import.meta.url);
const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, here), "utf8"));
const jsonFiles = (folder: string) =>
  readdirSync(new URL(folder, here))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length));

describe("usd", () => {
  it.each([
    [50, "$0.50"],
    [24999, "$249.99"],
    [25000, "$250.00"],
    [100000, "$1,000.00"],
    [123456789, "$1,234,567.89"],
  ])("writes %i cents as %s", (cents, text) => {
    expect(usd(cents)).toBe(text);
  });
});

describe("synthetic gift ledger", () => {
  it("files each gift under its own id", () => {
    for (const [id, gift] of gifts) expect(gift.giftId).toBe(id);
  });

  it("refuses a gift id that doesn't exist", () => {
    expect(() => findGift.run({ giftId: "gift-999" })).toThrow(/gift-999/);
  });
});

describe("fixtures", () => {
  it.each(jsonFiles("fixtures"))("%s replays over the synthetic data", async (id) => {
    const run = await runFromFixture(
      contract,
      fixtureSchema.parse(readJson(`fixtures/${id}.json`)),
    );
    expect(run.sources.length).toBeGreaterThan(0);
  });
});

// Built-in findings come from validation, which lives outside the example; here the contract's
// own checks run on each golden offer they would see, in order and honoring any gate.
describe("golden offers", () => {
  const ids = jsonFiles("golden");

  it("number at least ten and reach every route", () => {
    const routes = ids.map(
      (id) => goldenOfferSchema.parse(readJson(`golden/${id}.json`)).expected.route,
    );
    expect(ids.length).toBeGreaterThanOrEqual(10);
    expect(new Set(routes)).toEqual(new Set(["settled", "blocked", "review"]));
  });

  it.each(ids)("%s gets its expected contract findings", async (id) => {
    const golden = goldenOfferSchema.parse(readJson(`golden/${id}.json`));
    const expected = golden.expected.findings
      .filter(
        (finding) =>
          !BUILTIN_CHECK_IDS.has(finding.checkId) && finding.checkId !== JUDGMENT_CHECK_ID,
      )
      .map(({ checkId, path, severity }) => ({ checkId, path, severity }));

    const parsed: Record<string, unknown> = {};
    let checksRun = Object.keys(golden.offer.values).every((key) =>
      Object.hasOwn(contract.fields, key),
    );
    for (const [name, field] of Object.entries(contract.fields)) {
      const result = field.schema.safeParse(golden.offer.values[name]);
      if (golden.offer.values[name] === undefined || !result.success) checksRun = false;
      else parsed[name] = result.data;
    }
    if (!checksRun) {
      expect(expected).toEqual([]);
      return;
    }

    const fixture = fixtureSchema.parse(readJson(`fixtures/${golden.fixture}.json`));
    const run = await runFromFixture(contract, fixture);
    const context = createCheckContext(contract, {
      ...run,
      input: contract.input.parse(run.input),
    });
    const actual = [];
    for (const check of contract.checks) {
      const findings = check.run(parsed as never, context);
      for (const finding of findings) {
        for (const path of findingPaths(finding.path)) {
          const field = path.split(".")[0] ?? "";
          expect(check.covers as readonly string[]).toContain(field);
        }
        actual.push({
          checkId: check.id,
          path: [...findingPaths(finding.path)],
          severity: check.severity,
        });
      }
      if (check.gate === true && findings.length > 0) break;
    }
    expect(actual).toEqual(expected);
  });
});

const judgment = contract.judgment;
if (judgment === undefined) throw new Error("Version 2 has a judgment");
type Answers = Parameters<typeof judgment.judge>[0];

const valuesFor = (giftCents: number) => ({
  donorName: "Alpha Sample",
  giftCents,
  giftDate: "2026-03-14",
  goodsCents: 0,
  letter: `Dear Alpha Sample,\n\nThank you for your gift of ${usd(giftCents)}.`,
});

const answered = (
  thanksThisGift: boolean,
  readsWarm: boolean,
  register: Answers["register"],
): Answers => ({ thanksThisGift, readsWarm, register });

/** The judge's findings without their messages, which only explain them. */
const judge = (answers: Answers, giftCents: number) =>
  judgment.judge(answers, valuesFor(giftCents)).map(({ message: _, ...finding }) => finding);

describe("the judgment", () => {
  it("pins its model and asks three questions about the letter, none revisable", () => {
    expect(judgment.model).toEqual({ provider: "anthropic", id: "claude-sonnet-5-5" });
    expect(Object.keys(judgment.questions)).toEqual(["thanksThisGift", "readsWarm", "register"]);
    const questions: Questions = judgment.questions;
    for (const question of Object.values(questions)) {
      expect(question.covers).toEqual(["letter"]);
      expect(question.revise).toBeUndefined();
    }
    expect(judgedFields(contract)).toEqual(["letter"]);
  });

  it.each([
    ["no miss", answered(true, true, "warm")],
    ["a miss on thanking for this gift", answered(false, true, "formal")],
    ["a miss on warmth", answered(true, false, "formal")],
  ])("allows a small gift %s", (_, answers) => {
    expect(judge(answers, 100_00)).toEqual([]);
  });

  it("flags a small gift's letter that misses both, naming both questions", () => {
    expect(judgment.judge(answered(false, false, "warm"), valuesFor(100_00))).toEqual([
      {
        severity: "flag",
        questions: ["thanksThisGift", "readsWarm"],
        path: "letter",
        message: expect.stringMatching(/this specific gift.*warm and personal.*one miss/),
      },
    ]);
  });

  it.each([
    ["thanksThisGift", answered(false, true, "warm")],
    ["readsWarm", answered(true, false, "warm")],
  ])("gives a large gift no slack: one miss on %s is flagged", (question, answers) => {
    expect(judgment.judge(answers, valuesFor(2_500_00))).toEqual([
      {
        severity: "flag",
        questions: [question],
        path: "letter",
        message: expect.stringContaining("a gift of $1,000.00 or more allows no miss"),
      },
    ]);
  });

  it("counts a gift of exactly $1,000.00 as large, and $999.99 as small", () => {
    const oneMiss = answered(true, false, "formal");
    expect(NO_SLACK_FROM_CENTS).toBe(1_000_00);
    expect(judge(oneMiss, 1_000_00)).toEqual([
      { severity: "flag", questions: ["readsWarm"], path: "letter" },
    ]);
    expect(judge(oneMiss, 999_99)).toEqual([]);
    expect(judge(answered(false, false, "formal"), 999_99)).toEqual([
      { severity: "flag", questions: ["thanksThisGift", "readsWarm"], path: "letter" },
    ]);
  });

  it("settles a large gift's letter with no miss", () => {
    expect(judge(answered(true, true, "formal"), 1_000_00)).toEqual([]);
  });

  it("records a casual register as info, beside any flag", () => {
    expect(judge(answered(true, true, "casual"), 100_00)).toEqual([
      { severity: "info", questions: ["register"], path: "letter" },
    ]);
    expect(judge(answered(true, false, "casual"), 1_000_00)).toEqual([
      { severity: "flag", questions: ["readsWarm"], path: "letter" },
      { severity: "info", questions: ["register"], path: "letter" },
    ]);
  });

  it.each(["formal", "warm"] as const)("says nothing of a %s register", (register) => {
    expect(judge(answered(true, true, register), 100_00)).toEqual([]);
  });

  // The evals run each golden offer's answers through validation; here the judge alone must
  // give each one's expected judgment findings.
  it.each(jsonFiles("golden"))("gives %s its expected judgment findings", (id) => {
    const golden = goldenOfferSchema.parse(readJson(`golden/${id}.json`));
    const expected = golden.expected.findings
      .filter((finding) => finding.checkId === JUDGMENT_CHECK_ID)
      .map(({ path, severity }) => ({ path, severity }));
    if (golden.answers === undefined) {
      expect(expected).toEqual([]);
      return;
    }
    const values = Object.fromEntries(
      Object.entries(contract.fields).map(([name, field]) => [
        name,
        field.schema.parse(golden.offer.values[name]),
      ]),
    );
    const actual = judgment
      .judge(golden.answers as Answers, values as never)
      .map(({ path, severity }) => ({ path: [...findingPaths(path)], severity }));
    expect(actual).toEqual(expected);
  });
});

describe("version 1", () => {
  it("is frozen without a judgment", () => {
    expect(version1.version).toBe(1);
    expect(contract.version).toBe(2);
    expect(version1.judgment).toBeUndefined();
  });

  // Only the judgment changed, so an agent fills the same contract under both versions and its
  // runs stay comparable across the bump.
  it("shows an agent the same contract as version 2", () => {
    expect(agentViewHash(version1)).toBe(agentViewHash(contract));
  });
});
