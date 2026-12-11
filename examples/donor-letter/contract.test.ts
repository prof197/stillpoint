import { readdirSync, readFileSync } from "node:fs";
import {
  agentViewHash,
  answerDefinitions,
  answerKindOf,
  BUILTIN_CHECK_IDS,
  createCheckContext,
  describeAnswer,
  findingPaths,
  fixtureSchema,
  goldenOfferSchema,
  JUDGMENT_CHECK_ID,
  judgedFields,
  type Questions,
  questionGaps,
  runFromFixture,
  toleranceOf,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { contract, NO_SLACK_FROM_CENTS, WARMTH_BAR } from "./contract.ts";
import { gifts } from "./data.ts";
import { findGift } from "./lookups.ts";
import { usd } from "./usd.ts";
import { contract as version1 } from "./v1/contract.ts";
import { contract as version2 } from "./v2/contract.ts";
import {
  NO_SLACK_FROM_CENTS as VERSION3_LARGE_FROM_CENTS,
  WARMTH_BAR as VERSION3_WARMTH_BAR,
  contract as version3,
} from "./v3/contract.ts";
import { contract as version4 } from "./v4/contract.ts";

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
if (judgment === undefined) throw new Error("Version 3 has a judgment");
type Answers = Parameters<typeof judgment.judge>[0];

const valuesFor = (giftCents: number) => ({
  donorName: "Alpha Sample",
  giftCents,
  giftDate: "2026-03-14",
  goodsCents: 0,
  letter: `Dear Alpha Sample,\n\nThank you for your gift of ${usd(giftCents)}.`,
});

/** The judge's findings without their messages, which only explain them. */
const judge = (warmth: number, giftCents: number) =>
  judgment.judge({ warmth }, valuesFor(giftCents)).map(({ message: _, ...finding }) => finding);

const flagged = [{ severity: "flag", questions: ["warmth"], path: "letter" }];

describe("the judgment", () => {
  it("pins its model and asks one warmth question about the letter, not revisable", () => {
    expect(judgment.model).toEqual({ provider: "anthropic", id: "claude-sonnet-5-5" });
    expect(Object.keys(judgment.questions)).toEqual(["warmth"]);
    const warmth: Questions[string] = judgment.questions.warmth;
    expect(warmth.covers).toEqual(["letter"]);
    expect(warmth.revise).toBeUndefined();
    expect(judgedFields(contract)).toEqual(["letter"]);
  });

  it("asks it on a scale from 1 to 5, within 1, with every level described", () => {
    const { answer } = judgment.questions.warmth;
    expect(answerKindOf(answer)).toBe("scale");
    expect(describeAnswer(answer)).toBe("1 to 5, within 1");
    expect(toleranceOf(answer)).toBe(1);
    expect(Object.keys(answerDefinitions(answer) ?? {})).toEqual(["1", "2", "3", "4", "5"]);
  });

  // `stillpoint check` refuses a current version whose questions lack criteria.
  it("gives every question the criteria a current version needs", () => {
    const questions: Questions = judgment.questions;
    for (const question of Object.values(questions)) expect(questionGaps(question)).toEqual([]);
  });

  it("holds a large gift's letter to a higher level than any other gift's", () => {
    expect(NO_SLACK_FROM_CENTS).toBe(1_000_00);
    expect(WARMTH_BAR).toEqual({ large: 4, other: 3 });
  });

  it.each([3, 4, 5])("settles a small gift's letter at warmth %i", (warmth) => {
    expect(judge(warmth, 100_00)).toEqual([]);
  });

  it.each([1, 2])("flags a small gift's letter at warmth %i", (warmth) => {
    expect(judge(warmth, 100_00)).toEqual(flagged);
  });

  it.each([4, 5])("settles a large gift's letter at warmth %i", (warmth) => {
    expect(judge(warmth, 2_500_00)).toEqual([]);
  });

  it.each([1, 2, 3])("flags a large gift's letter at warmth %i", (warmth) => {
    expect(judge(warmth, 2_500_00)).toEqual(flagged);
  });

  it("counts a gift of exactly $1,000.00 as large, and $999.99 as small", () => {
    expect(judge(3, 1_000_00)).toEqual(flagged);
    expect(judge(4, 1_000_00)).toEqual([]);
    expect(judge(3, 999_99)).toEqual([]);
    expect(judge(2, 999_99)).toEqual(flagged);
  });

  it("says the level and the bar in its message", () => {
    expect(judgment.judge({ warmth: 3 }, valuesFor(1_000_00))).toEqual([
      {
        severity: "flag",
        questions: ["warmth"],
        path: "letter",
        message: "The letter's warmth is level 3 of 5; a gift of $1,000.00 or more needs level 4.",
      },
    ]);
    expect(judgment.judge({ warmth: 2 }, valuesFor(999_99))).toEqual([
      {
        severity: "flag",
        questions: ["warmth"],
        path: "letter",
        message: "The letter's warmth is level 2 of 5; a gift under $1,000.00 needs level 3.",
      },
    ]);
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
    const answers: Answers = z
      .strictObject({ warmth: judgment.questions.warmth.answer })
      .parse(golden.answers);
    const actual = judgment
      .judge(answers, values as never)
      .map(({ path, severity }) => ({ path: [...findingPaths(path)], severity }));
    expect(actual).toEqual(expected);
  });
});

describe("earlier versions", () => {
  it("are frozen: version 1 without a judgment, version 2 with its three questions, version 3 with warmth", () => {
    expect(version1.version).toBe(1);
    expect(version2.version).toBe(2);
    expect(version3.version).toBe(3);
    expect(version4.version).toBe(4);
    expect(contract.version).toBe(5);
    expect(Object.keys(version3.judgment?.questions ?? {})).toEqual(["warmth"]);
    expect(version1.judgment).toBeUndefined();
    expect(Object.keys(version2.judgment?.questions ?? {})).toEqual([
      "thanksThisGift",
      "readsWarm",
      "register",
    ]);
  });

  // Only the judgment changed at each bump, so an agent fills the same contract under every
  // version, and a run recorded under one carries its evidence to the next through replay.
  it("show an agent the same contract as version 5", () => {
    expect(agentViewHash(version1)).toBe(agentViewHash(contract));
    expect(agentViewHash(version2)).toBe(agentViewHash(contract));
    expect(agentViewHash(version3)).toBe(agentViewHash(contract));
    expect(agentViewHash(version4)).toBe(agentViewHash(contract));
  });

  // Version 5 only declares the letter free, so replay holds it to the checks and the judgment.
  it("differ from version 5 only in its free field, after version 4", () => {
    expect(version4.free).toBeUndefined();
    expect(contract.free).toEqual(["letter"]);
    expect(contract.judgment?.questions).toEqual(version4.judgment?.questions);
    expect(contract.checks.map((check) => check.id)).toEqual(
      version4.checks.map((check) => check.id),
    );
  });

  // Version 4 resolves a contradiction in version 3's wording; it doesn't lower the bar.
  it("keep version 3's bars, changing only what the warmth question says", () => {
    expect(WARMTH_BAR).toEqual(VERSION3_WARMTH_BAR);
    expect(NO_SLACK_FROM_CENTS).toBe(VERSION3_LARGE_FROM_CENTS);
    const before = version3.judgment?.questions.warmth;
    const after = contract.judgment?.questions.warmth;
    expect(after?.ask).toBe(before?.ask);
    expect(after?.criteria).not.toBe(before?.criteria);
  });
});
