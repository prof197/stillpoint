import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived } from "../contract/index.ts";
import { citeArgSchema } from "./citations.ts";
import { createHandlers } from "./create.ts";
import { FakeReview, sampleJudgedRun, sampleRun } from "./fake-review.ts";
import { CommandFailure } from "./handlers.ts";
import { buildProgram } from "./program.ts";
import { resolveVerdicts, verdictArgSchema } from "./verdicts.ts";

// Only a correction loads the run's contract; the fake review API never reads it.
const invoiceDefinition = {
  name: "invoice",
  version: 1,
  source: import.meta.url,
  description: "A toy invoice.",
  input: z.object({}),
  fields: { totalCents: derived(z.number()) },
  checks: [],
};
const invoice = defineContract(invoiceDefinition);

function setup() {
  const review = new FakeReview();
  review.details.set("run-001", sampleRun());
  const lines: string[] = [];
  const opened: (readonly unknown[])[] = [];
  const handlers = createHandlers({
    openReview: (_db, contracts) => {
      opened.push(contracts);
      return review;
    },
    importModule: async (path) => (path === "invoice.ts" ? { invoice } : {}),
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
  });
  return { review, lines, handlers, opened };
}

async function problemsOf(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CommandFailure);
  return (error as CommandFailure).problems;
}

const BLOCKER = {
  checkId: "total_matches_lines",
  checkKind: "contract" as const,
  severity: "blocker" as const,
  path: ["totalCents"],
  message: "The total isn't the sum of the lines",
};

describe("approve", () => {
  it("approves the offer seen, by the person named, and prints the settled values", async () => {
    const { review, lines, handlers } = setup();
    review.result = { status: "settled", values: { totalCents: 5000 }, blockers: [], missing: [] };
    await handlers.approve({
      db: "x.db",
      runId: "run-001",
      by: "reviewer-one",
      offer: 1,
      verdicts: [],
    });
    // The run is read to find the offer by its number within the run.
    expect(review.calls).toEqual([
      ["show", "run-001"],
      ["approve", "run-001", { by: "reviewer-one", offerSeq: 3, verdicts: [] }],
    ]);
    expect(lines).toEqual(["run-001 settled by reviewer-one.", "  totalCents  5000"]);
  });

  it("matches each verdict to a flag on the approved offer", async () => {
    const { review, handlers } = setup();
    await handlers.approve({
      db: "x.db",
      runId: "run-001",
      by: "reviewer-one",
      offer: 1,
      verdicts: ["total_is_round=wrong", "qty_sane@lines.0.qty=right"],
    });
    expect(review.calls.at(-1)).toEqual([
      "approve",
      "run-001",
      {
        by: "reviewer-one",
        offerSeq: 3,
        verdicts: [
          { checkId: "total_is_round", path: ["totalCents"], verdict: "wrong" },
          { checkId: "qty_sane", path: ["lines.0.qty"], verdict: "right" },
        ],
      },
    ]);
  });

  it("fails with the blockers that stood, and says how to settle anyway", async () => {
    const { review, handlers } = setup();
    review.result = { status: "review", blockers: [BLOCKER], missing: [] };
    const args = { db: "x.db", runId: "run-001", by: "r", offer: 1, verdicts: [] };
    expect(await problemsOf(handlers.approve(args))).toEqual([
      "run-001 isn't settled: it is review.",
      "  blocker total_matches_lines at totalCents: The total isn't the sum of the lines",
      "Correct the values, or settle despite what stands with: stillpoint correct --override <reason>",
    ]);
  });

  it("lets the API's own refusals through", async () => {
    const { review, handlers } = setup();
    review.approve = () => Promise.reject(new Error("offer 3 is stale"));
    const args = { db: "x.db", runId: "run-001", by: "r", offer: 1, verdicts: [] };
    await expect(handlers.approve(args)).rejects.toThrow(/stale/);
  });

  it("takes the offer's number within the run, and refuses one the run doesn't have", async () => {
    const { review, handlers } = setup();
    review.details.set("run-002", sampleJudgedRun("run-002"));
    const args = { db: "x.db", runId: "run-002", by: "r", verdicts: [] };
    await handlers.approve({ ...args, offer: 1 });
    expect(review.calls.at(-1)).toEqual([
      "approve",
      "run-002",
      { by: "r", offerSeq: 3, verdicts: [] },
    ]);
    expect(await problemsOf(handlers.approve({ ...args, offer: 3 }))).toEqual([
      "run-002 has 2 offers: --offer is 1 to 2, as review show numbers them",
    ]);
    expect(await problemsOf(handlers.approve({ ...args, runId: "run-001", offer: 2 }))).toEqual([
      "run-001 has one offer: --offer is 1, as review show numbers them",
    ]);
  });
});

describe("the note on a judged run at assist reviewed without answers", () => {
  // The fake's judged run: thank_you_note@1, waiting at assist with a flag on its letter.
  const note = defineContract({
    name: "thank_you_note",
    version: 1,
    source: import.meta.url,
    description: "A toy thank-you note.",
    input: z.object({}),
    fields: { donorName: derived(z.string()), letter: derived(z.string()) },
    checks: [],
    judgment: {
      model: { provider: "synthetic", id: "judge-1" },
      questions: {
        readsWarm: { ask: "Does it read warm?", covers: ["letter"], answer: z.boolean() },
        namesDonor: { ask: "Does it name the donor?", covers: ["letter"], answer: z.boolean() },
      },
      judge: () => [],
    },
  });

  function judgedSetup(run = sampleJudgedRun("run-002")) {
    const review = new FakeReview();
    review.details.set("run-002", run);
    review.result = { status: "settled", values: {}, blockers: [], missing: [] };
    const lines: string[] = [];
    const handlers = createHandlers({
      openReview: () => review,
      importModule: async (path) => (path === "note.ts" ? { note } : {}),
      output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
    });
    return { review, lines, handlers };
  }
  const approveArgs = { db: "x.db", runId: "run-002", by: "r", offer: 2, verdicts: [] };
  const correctArgs = {
    db: "x.db",
    contracts: ["note.ts"],
    runId: "run-002",
    by: "r",
    values: { letter: "Thank you, Donor 1." },
    notes: {},
    cites: [],
    verdicts: [],
  };

  it("follows an approval with a note naming the --answer flags, its questions from the model's answers", async () => {
    const { lines, handlers } = judgedSetup();
    await handlers.approve(approveArgs);
    expect(lines).toEqual([
      "run-002 settled by r.",
      "Note: this review gave no answers, so it doesn't measure the judgment's agreement with people; at assist, add --answer readsWarm=<value> --contracts <modules...>.",
    ]);
  });

  it("names every question of the run's version when given its contract, and still settles", async () => {
    const { review, lines, handlers } = judgedSetup();
    await handlers.approve({ ...approveArgs, contracts: ["note.ts"] });
    expect(review.calls.at(-1)?.[0]).toBe("approve");
    expect(lines.at(-1)).toBe(
      "Note: this review gave no answers, so it doesn't measure the judgment's agreement with people; at assist, add --answer readsWarm=<value> --answer namesDonor=<value> --contracts <modules...>.",
    );
  });

  it("follows a correction with the note, without --contracts, which it already names", async () => {
    const { lines, handlers } = judgedSetup();
    await handlers.correct(correctArgs);
    expect(lines).toEqual([
      "run-002 settled by r.",
      "Note: this review gave no answers, so it doesn't measure the judgment's agreement with people; at assist, add --answer readsWarm=<value> --answer namesDonor=<value>.",
    ]);
  });

  it("gives no note when the review answers, or when the run doesn't wait at assist", async () => {
    const answered = judgedSetup();
    await answered.handlers.approve({
      ...approveArgs,
      answers: { readsWarm: true },
      contracts: ["note.ts"],
    });
    await answered.handlers.correct({ ...correctArgs, answers: { readsWarm: true } });
    expect(answered.lines).toEqual(["run-002 settled by r.", "run-002 settled by r."]);

    const run = sampleJudgedRun("run-002");
    const atAuto = {
      ...run,
      view: { ...run.view, reasons: run.view.reasons.filter((reason) => reason.kind !== "assist") },
    };
    const flagged = judgedSetup(atAuto);
    await flagged.handlers.approve(approveArgs);
    await flagged.handlers.correct(correctArgs);
    expect(flagged.lines).toEqual(["run-002 settled by r.", "run-002 settled by r."]);
  });
});

describe("correct", () => {
  it("sends the person's values, notes, verdicts on the latest offer, and an override", async () => {
    const { review, lines, handlers } = setup();
    review.result = { status: "settled", values: { totalCents: 4000 }, blockers: [], missing: [] };
    await handlers.correct({
      db: "x.db",
      contracts: ["invoice.ts"],
      runId: "run-001",
      by: "reviewer-one",
      values: { totalCents: 4000 },
      notes: { totalCents: "Two units were returned" },
      cites: [],
      verdicts: ["total_is_round=right"],
      override: "Confirmed with the buyer",
    });
    expect(review.calls).toEqual([
      ["show", "run-001"],
      [
        "correct",
        "run-001",
        {
          by: "reviewer-one",
          values: { totalCents: 4000 },
          notes: { totalCents: "Two units were returned" },
          verdicts: [{ checkId: "total_is_round", path: ["totalCents"], verdict: "right" }],
          override: { reason: "Confirmed with the buyer" },
        },
      ],
    ]);
    expect(lines[0]).toBe("run-001 settled by reviewer-one.");
  });

  it("sends no override unless one is given, and fails when a blocker stands", async () => {
    const { review, handlers } = setup();
    review.result = { status: "review", blockers: [BLOCKER], missing: [] };
    const args = {
      db: "x.db",
      contracts: ["invoice.ts"],
      runId: "run-001",
      by: "r",
      values: { totalCents: 4000 },
      notes: {},
      cites: [],
      verdicts: [],
    };
    const problems = await problemsOf(handlers.correct(args));
    expect(problems.at(-1)).toBe(
      "Correct them, or settle despite what stands with --override <reason>.",
    );
    expect(review.calls).toEqual([
      ["correct", "run-001", { by: "r", values: { totalCents: 4000 }, notes: {}, verdicts: [] }],
    ]);
  });

  it("sends each --cite as a citation of the corrected value, in the order given", async () => {
    const { review, handlers } = setup();
    await handlers.correct({
      db: "x.db",
      contracts: ["invoice.ts"],
      runId: "run-001",
      by: "r",
      values: { customer: "Customer One" },
      notes: {},
      cites: ["customer=get_order-1@customer", "customer=note-1", "lines.0=get_order-1@lines.0"],
      verdicts: [],
    });
    expect(review.calls.at(-1)).toEqual([
      "correct",
      "run-001",
      {
        by: "r",
        values: { customer: "Customer One" },
        notes: {},
        citations: {
          customer: [{ source: "get_order-1", at: "customer" }, { source: "note-1" }],
          "lines.0": [{ source: "get_order-1", at: "lines.0" }],
        },
        verdicts: [],
      },
    ]);
  });

  it("refuses a --cite it can't read, before opening the ledger", async () => {
    const { review, handlers } = setup();
    const problems = await problemsOf(
      handlers.correct({
        db: "x.db",
        contracts: ["invoice.ts"],
        runId: "run-001",
        by: "r",
        values: { customer: "Customer One" },
        notes: {},
        cites: ["customer", "customer=get_order-1@", "=get_order-1"],
        verdicts: [],
      }),
    );
    expect(problems).toHaveLength(3);
    expect(problems[0]).toMatch(/^--cite customer: expected path=source/);
    expect(review.calls).toEqual([]);
    expect(citeArgSchema.parse("a.0.b=src@x.1")).toEqual({
      path: "a.0.b",
      source: "src",
      at: "x.1",
    });
  });

  it("names each field a correction left missing", async () => {
    const { review, handlers } = setup();
    review.result = { status: "review", blockers: [], missing: ["freightCents"] };
    const problems = await problemsOf(
      handlers.correct({
        db: "x.db",
        contracts: ["invoice.ts"],
        runId: "run-001",
        by: "r",
        values: {},
        notes: {},
        cites: [],
        verdicts: [],
      }),
    );
    expect(problems).toEqual([
      "run-001 isn't settled: it is review.",
      "  missing freightCents",
      "Correct them, or settle despite what stands with --override <reason>.",
    ]);
  });

  it("opens the review API with the contracts its modules export", async () => {
    const { handlers, opened } = setup();
    const args = {
      db: "x.db",
      runId: "run-001",
      by: "r",
      values: {},
      notes: {},
      cites: [],
      verdicts: [],
    };
    await handlers.correct({ ...args, contracts: ["invoice.ts", "invoice.ts"] });
    expect(opened).toEqual([[invoice]]);
    expect(await problemsOf(handlers.correct({ ...args, contracts: ["other.ts"] }))).toEqual([
      "no contract is exported by other.ts",
    ]);
  });

  it("refuses a note on a field it doesn't correct", async () => {
    const { review, handlers } = setup();
    const args = {
      db: "x.db",
      contracts: ["invoice.ts"],
      runId: "run-001",
      by: "r",
      values: { totalCents: 4000 },
      notes: { freightCents: "Free" },
      cites: [],
      verdicts: [],
    };
    expect(await problemsOf(handlers.correct(args))).toEqual([
      "--note freightCents: freightCents isn't one of the fields corrected",
    ]);
    expect(review.calls).toEqual([]);
  });
});

describe("reject", () => {
  it("closes the run with the person and the reason", async () => {
    const { review, lines, handlers } = setup();
    review.result = { status: "rejected", blockers: [], missing: [] };
    await handlers.reject({ db: "x.db", runId: "run-001", by: "r", reason: "Wrong order" });
    expect(review.calls).toEqual([["reject", "run-001", { by: "r", reason: "Wrong order" }]]);
    expect(lines).toEqual(["run-001 rejected by r."]);
  });
});

describe("--verdict", () => {
  const findings = sampleRun().history.flatMap((e) =>
    e.type === "offer_made" ? e.validation.findings : [],
  );
  const twice = [...findings, { ...findings[0], path: ["freightCents"] } as (typeof findings)[0]];

  it("parses check=verdict and check@path=verdict", () => {
    expect(verdictArgSchema.parse("total_is_round=right")).toEqual({
      checkId: "total_is_round",
      path: undefined,
      verdict: "right",
    });
    expect(verdictArgSchema.parse("qty_sane@lines.0.qty=wrong")).toEqual({
      checkId: "qty_sane",
      path: "lines.0.qty",
      verdict: "wrong",
    });
    expect(verdictArgSchema.parse("taxIncluded@taxCents=right")).toEqual({
      checkId: "taxIncluded",
      path: "taxCents",
      verdict: "right",
    });
  });

  it("refuses anything else", () => {
    for (const bad of ["x", "total=yes", "Total=right", "a@=right", "a@b..c=wrong", "a=right=x"]) {
      expect(verdictArgSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("refuses a flag the offer doesn't carry, an ambiguous check, and a flag judged twice", () => {
    expect(() => resolveVerdicts(["nope=right", "bad"], findings)).toThrow(CommandFailure);
    const problems = (() => {
      try {
        resolveVerdicts(["nope=right", "bad", "total_is_round=right"], twice);
        return [];
      } catch (error) {
        return (error as CommandFailure).problems;
      }
    })();
    expect(problems).toEqual([
      "--verdict nope=right: the offer has no such flag; its flags are total_is_round@totalCents; qty_sane@lines.0.qty; total_is_round@freightCents",
      "--verdict bad: expected check=right|wrong, check@path=right|wrong, or judgment:question[,question][@path]=right|wrong",
      "--verdict total_is_round=right: total_is_round flagged totalCents; freightCents; add @path to name one",
    ]);
    expect(() =>
      resolveVerdicts(["qty_sane=right", "qty_sane@lines.0.qty=wrong"], findings),
    ).toThrow(/already has a verdict/);
    expect(() => resolveVerdicts(["qty_sane=right"], [])).toThrow(/it has none/);
  });

  it("names a flag at several paths by any one of them", () => {
    const both = { ...findings[0], checkId: "covers_both", path: ["letter", "goodsCents"] };
    const flagged = [both as (typeof findings)[0]];
    for (const path of ["letter", "goodsCents"]) {
      expect(resolveVerdicts([`covers_both@${path}=right`], flagged)).toEqual([
        { checkId: "covers_both", path: ["letter", "goodsCents"], verdict: "right" },
      ]);
    }
    expect(() => resolveVerdicts(["covers_both@letter.goodsCents=right"], flagged)).toThrow(
      /its flags are covers_both@letter, goodsCents/,
    );
  });

  it("only takes verdicts on flags, not on blockers or info", () => {
    expect(() => resolveVerdicts(["total_matches_lines=wrong"], [BLOCKER])).toThrow(/no such flag/);
  });

  it("documents the syntax in --help", () => {
    const approve = buildProgram(
      createHandlers({ openReview: () => new FakeReview(), output: { out() {}, err() {} } }),
    ).commands.find((c) => c.name() === "approve");
    const help = approve?.helpInformation() ?? "";
    expect(help).toMatch(/--verdict <check\[:questions\]\[@path\]=right\|wrong\.\.\.>/);
    expect(help).toMatch(/qty_sane@lines\.0\.qty=right/);
    expect(help).toMatch(/judgment:warmth@letter=wrong/);
  });

  const judgmentFlag = (questions: string[], path = ["letter"]) => ({
    checkId: "judgment",
    checkKind: "judgment" as const,
    severity: "flag" as const,
    path,
    message: `${questions.join(", ")} says no`,
    questions,
  });

  it("parses the questions a judgment flag rests on", () => {
    expect(verdictArgSchema.parse("judgment:readsWarm,namesDonor@letter=wrong")).toEqual({
      checkId: "judgment",
      path: "letter",
      questions: ["readsWarm", "namesDonor"],
      verdict: "wrong",
    });
    expect(verdictArgSchema.parse("judgment:readsWarm=right")).toMatchObject({
      questions: ["readsWarm"],
    });
    for (const bad of [
      "judgment:=right",
      "judgment:a,=right",
      "judgment:1a=right",
      "judgment@x:a=right",
    ]) {
      expect(verdictArgSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it("names a judgment flag by its questions when several share a path", () => {
    const flags = [judgmentFlag(["readsWarm"]), judgmentFlag(["namesDonor", "readsWarm"])];
    expect(resolveVerdicts(["judgment:readsWarm@letter=wrong"], flags)).toEqual([
      { checkId: "judgment", path: ["letter"], questions: ["readsWarm"], verdict: "wrong" },
    ]);
    // Questions name a flag whatever order they're given in.
    expect(resolveVerdicts(["judgment:readsWarm,namesDonor=right"], flags)).toEqual([
      {
        checkId: "judgment",
        path: ["letter"],
        questions: ["namesDonor", "readsWarm"],
        verdict: "right",
      },
    ]);
    expect(() => resolveVerdicts(["judgment=right"], flags)).toThrow(CommandFailure);
    const problems = (() => {
      try {
        resolveVerdicts(["judgment=right"], flags);
        return [];
      } catch (error) {
        return (error as CommandFailure).problems;
      }
    })();
    expect(problems).toEqual([
      "--verdict judgment=right: judgment flagged judgment:readsWarm@letter; judgment:namesDonor,readsWarm@letter; add :questions to name one",
    ]);
    expect(() => resolveVerdicts(["judgment:namesDonor=right"], flags)).toThrow(CommandFailure);
  });

  it("gives a lone judgment flag's questions to a verdict that names none", () => {
    expect(resolveVerdicts(["judgment=right"], [judgmentFlag(["readsWarm"])])).toEqual([
      { checkId: "judgment", path: ["letter"], questions: ["readsWarm"], verdict: "right" },
    ]);
    expect(() =>
      resolveVerdicts(
        ["judgment=right", "judgment:readsWarm=wrong"],
        [judgmentFlag(["readsWarm"])],
      ),
    ).toThrow(CommandFailure);
  });

  it("matches verdicts against the judgment's flags on the approved offer", async () => {
    const { review, handlers } = setup();
    review.details.set("run-002", sampleJudgedRun("run-002"));
    await handlers.approve({
      db: "x.db",
      runId: "run-002",
      by: "reviewer-one",
      offer: 2,
      verdicts: ["judgment:readsWarm=wrong"],
    });
    expect(review.calls.at(-1)).toEqual([
      "approve",
      "run-002",
      {
        by: "reviewer-one",
        offerSeq: 6,
        verdicts: [
          { checkId: "judgment", path: ["letter"], questions: ["readsWarm"], verdict: "wrong" },
        ],
      },
    ]);
  });
});

describe("--answer", () => {
  it("passes a reviewer's answers to approve and correct", async () => {
    const { review, handlers, opened } = setup();
    await handlers.approve({
      db: "x.db",
      runId: "run-001",
      by: "r",
      offer: 1,
      verdicts: [],
      answers: { readsWarm: false, register: "formal" },
      contracts: ["invoice.ts"],
    });
    // The loop reads answers by the contract's questions, so approve opens it with the contract.
    expect(opened).toEqual([[invoice]]);
    await handlers.correct({
      db: "x.db",
      contracts: ["invoice.ts"],
      runId: "run-001",
      by: "r",
      values: { totalCents: 5000 },
      notes: {},
      cites: [],
      verdicts: [],
      answers: { readsWarm: true },
    });
    const decisions = review.calls.filter(([call]) => call !== "show");
    expect(decisions.map(([, , input]) => (input as { answers?: unknown }).answers)).toEqual([
      { readsWarm: false, register: "formal" },
      { readsWarm: true },
    ]);
  });

  it("refuses answers to approve without the run's contract", async () => {
    const { review, handlers } = setup();
    const args = { db: "x.db", runId: "run-001", by: "r", offer: 1, verdicts: [] };
    expect(await problemsOf(handlers.approve({ ...args, answers: { readsWarm: true } }))).toEqual([
      "--answer needs --contracts: the modules that export the run's contract, whose questions read your answers",
    ]);
    expect(review.calls).toEqual([]);
  });

  it("sends no answers when none are given", async () => {
    const { review, handlers } = setup();
    const args = { db: "x.db", runId: "run-001", by: "r", offer: 1, verdicts: [] };
    await handlers.approve({ ...args, answers: {} });
    expect(review.calls.at(-1)?.[2]).not.toHaveProperty("answers");
  });
});

describe("serve", () => {
  it("serves the contracts its modules export, on the ledger and label given", async () => {
    const served: unknown[] = [];
    const handlers = createHandlers({
      openReview: () => new FakeReview(),
      serve: async (options) => {
        served.push(options);
      },
      importModule: async () => ({ invoice, again: invoice }),
      output: { out() {}, err() {} },
    });
    await handlers.serve({ modules: ["invoice.ts"], db: "runs.db", label: "trial" });
    expect(served).toEqual([{ db: "runs.db", contracts: [invoice], label: "trial" }]);
    served.length = 0;
    await handlers.serve({
      modules: ["invoice.ts"],
      db: "runs.db",
      answers: "answers.jsonl",
      liveJudgment: true,
    });
    expect(served).toEqual([
      { db: "runs.db", contracts: [invoice], answers: "answers.jsonl", liveJudgment: true },
    ]);
  });

  it("refuses two contracts with one name, and a module it can't import", async () => {
    const handlers = createHandlers({
      openReview: () => new FakeReview(),
      serve: async () => {},
      importModule: async (path) => {
        if (path === "gone.ts") throw new Error("not found");
        // A copy loses the brand, so a second contract by that name is defined anew.
        return { invoice: path === "a.ts" ? invoice : defineContract({ ...invoiceDefinition }) };
      },
      output: { out() {}, err() {} },
    });
    const problems = await problemsOf(
      handlers.serve({ modules: ["a.ts", "b.ts", "gone.ts"], db: "runs.db" }),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toBe('two contracts are named "invoice": a.ts#invoice, b.ts#invoice');
    expect(problems[1]).toBe("gone.ts: couldn't import it: not found");
  });
});
