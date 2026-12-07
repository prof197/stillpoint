import { describe, expect, it } from "vitest";
import { explainReason } from "../loop/index.ts";
import { createHandlers } from "./create.ts";
import { FakeReview, sampleJudgedRun, sampleRun } from "./fake-review.ts";

function setup() {
  const review = new FakeReview();
  const lines: string[] = [];
  const opened: string[] = [];
  const handlers = createHandlers({
    openReview: (db) => {
      opened.push(db);
      return review;
    },
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
  });
  return { review, lines, opened, handlers };
}

describe("review list", () => {
  it("groups the waiting runs by population, with each run's contract and reasons", async () => {
    const { review, lines, opened, handlers } = setup();
    const other = { ...sampleRun("run-0002").view, population: "order_total@2" };
    review.runs = [sampleRun("run-001").view, other, sampleRun("run-003").view];
    await handlers.reviewList({ db: "queue.db" });
    expect(opened).toEqual(["queue.db"]);
    expect(lines).toEqual([
      "3 runs wait for review.",
      "",
      "order_total@2 label=trial",
      "  run-001   order_total@2  assist; flag total_is_round at totalCents; flag qty_sane at lines.0.qty",
      "  run-003   order_total@2  assist; flag total_is_round at totalCents; flag qty_sane at lines.0.qty",
      "",
      "order_total@2",
      "  run-0002  order_total@2  assist; flag total_is_round at totalCents; flag qty_sane at lines.0.qty",
    ]);
  });

  it("passes the population filter to the API, and says when nothing waits", async () => {
    const { review, lines, handlers } = setup();
    await handlers.reviewList({ db: "queue.db", population: "order_total@1" });
    expect(review.calls).toEqual([["waiting", { population: "order_total@1" }]]);
    expect(lines).toEqual(["No runs are waiting for review."]);
  });

  it("says why each run waits, whatever the reason", async () => {
    const { review, lines, handlers } = setup();
    review.runs = [
      {
        ...sampleRun().view,
        reasons: [
          explainReason({ kind: "as_is" }),
          explainReason({ kind: "missing", fields: ["totalCents", "lines"] }),
          explainReason({ kind: "exhausted", blockedSubmits: 3, limit: 3 }),
        ],
      },
    ];
    await handlers.reviewList({ db: "queue.db" });
    expect(lines.at(-1)).toBe(
      "  run-001  order_total@2  submitted as is; missing totalCents, lines; exhausted after 3 of 3 blocked submits",
    );
  });
});

describe("review show", () => {
  it("shows values with the source behind each, findings, reasons and the offer to approve", async () => {
    const { review, lines, handlers } = setup();
    review.details.set("run-001", sampleRun());
    await handlers.reviewShow({ db: "queue.db", runId: "run-001" });
    expect(review.calls).toEqual([["show", "run-001"]]);
    expect(lines).toEqual([
      "run-001  order_total@2  review",
      "population  order_total@2 label=trial",
      "",
      "Values (offer 3, by the agent)",
      "  totalCents  5000",
      '    from src-1 (recorded by lookup get_order {"orderId":"order-001"})',
      "  freightCents  0",
      "    from note-1 (supplied by the agent)",
      '  lines  [{"sku":"sku-001","qty":5}]',
      '    lines.0.qty from src-1 at lines.0.quantity (recorded by lookup get_order {"orderId":"order-001"})',
      "",
      "Findings",
      "  flag  total_is_round  totalCents  total_is_round looks off",
      "  flag  qty_sane  lines.0.qty  qty_sane looks off",
      "",
      "Reasons",
      "  assist: every run in this population waits for a person",
      "  flag total_is_round at totalCents: total_is_round looks off",
      "  flag qty_sane at lines.0.qty: qty_sane looks off",
      "",
      "To approve offer 3: stillpoint approve run-001 --by <name> --offer 3",
    ]);
  });

  it("marks a value with no citation, and a citation to a source the run never recorded", async () => {
    const { review, lines, handlers } = setup();
    const run = sampleRun();
    review.details.set("run-001", {
      ...run,
      draft: {
        values: { totalCents: 5000, freightCents: 0 },
        citations: { totalCents: [{ source: "src-9" }], note: [{ source: "note-1" }] },
      },
    });
    await handlers.reviewShow({ db: "queue.db", runId: "run-001" });
    expect(lines.slice(3, 9)).toEqual([
      "Values (offer 3, by the agent)",
      "  totalCents  5000",
      "    from src-9 (a source this run never recorded)",
      "  freightCents  0",
      "    no citation",
      "  note (no value) from note-1 (supplied by the agent)",
    ]);
  });

  it("says when a run has no offer yet, and offers no approval once it's settled", async () => {
    const { review, lines, handlers } = setup();
    const run = sampleRun();
    review.details.set("run-001", {
      view: { ...run.view, status: "open", reasons: [] },
      draft: undefined,
      offerSeq: undefined,
      history: run.history.slice(0, 2),
    });
    await handlers.reviewShow({ db: "queue.db", runId: "run-001" });
    expect(lines).toEqual([
      "run-001  order_total@2  open",
      "population  order_total@2 label=trial",
      "",
      "No offer yet.",
      "",
      "Reasons",
      "  none recorded",
    ]);
  });

  it("names the person behind a correction", async () => {
    const { review, lines, handlers } = setup();
    const run = sampleRun();
    const correction = {
      ...run.history[2],
      seq: 5,
      by: { kind: "person", name: "reviewer-one" },
      supplied: [],
    } as (typeof run.history)[number];
    review.details.set("run-001", {
      ...run,
      view: { ...run.view, status: "settled" },
      offerSeq: 5,
      history: [...run.history, correction],
    });
    await handlers.reviewShow({ db: "queue.db", runId: "run-001" });
    expect(lines).toContain("Values (offer 5, by reviewer-one)");
    expect(lines).toContain("    from note-1 (supplied by the agent)");
    expect(lines.join("\n")).not.toMatch(/To approve/);
  });
});

describe("review show on a judged run", () => {
  it("shows the judgment's findings, each call, and what the agent revised", async () => {
    const { review, lines, handlers } = setup();
    review.details.set("run-002", sampleJudgedRun());
    await handlers.reviewShow({ db: "queue.db", runId: "run-002" });
    expect(lines.slice(lines.indexOf("Findings"))).toEqual([
      "Findings",
      "  flag  judgment (on readsWarm)  letter  The letter reads cold",
      "  info  judgment (on register)  letter  The letter is formal",
      "",
      "Judgment",
      "  offer 3  synthetic/judge-1  answered, $0.0120",
      "  offer 6  synthetic/judge-1  answered from the cache, $0.0000",
      "",
      "Revised",
      "  sent back at offer 3",
      "    flag  judgment (on namesDonor)  letter  The letter doesn't name the donor [the agent may revise]",
      "    changed by offer 6:",
      '      letter  "Thank you for your gift." -> "Thank you for your gift, Donor 1."',
      "",
      "Reasons",
      "  flag judgment at letter: The letter reads cold",
      "  revised: the agent revised against judgment at letter, so a person sees what fired and what changed",
      "  assist: every run in this population waits for a person",
      "",
      "To approve offer 6: stillpoint approve run-002 --by <name> --offer 6",
      "Give your own answer to each judgment question with --answer <question>=<value>.",
    ]);
  });

  it("never shows the model's answers, so a reviewer's own stay their own", async () => {
    const { review, lines, handlers } = setup();
    review.details.set("run-002", sampleJudgedRun());
    await handlers.reviewShow({ db: "queue.db", runId: "run-002" });
    expect(lines.join("\n")).not.toMatch(/false|answers/);
  });

  it("shows a judgment that failed, with its error and cost", async () => {
    const { review, lines, handlers } = setup();
    const run = sampleJudgedRun();
    review.details.set("run-002", {
      ...run,
      history: run.history.map((event) =>
        event.type === "judged" && event.seq === 7
          ? { ...event, result: { ok: false, error: "Rate limited" }, costUsd: 0.001 }
          : event,
      ),
    });
    await handlers.reviewShow({ db: "queue.db", runId: "run-002" });
    expect(lines).toContain("  offer 6  synthetic/judge-1  failed, $0.0010: Rate limited");
  });

  it("says when a revision changed nothing", async () => {
    const { review, lines, handlers } = setup();
    const run = sampleJudgedRun();
    // The agent submitted again over the same offer.
    const history = run.history.map((event) =>
      event.type === "submitted" && event.seq === 8 ? { ...event, offerSeq: 3 } : event,
    );
    review.details.set("run-002", { ...run, offerSeq: 3, history });
    await handlers.reviewShow({ db: "queue.db", runId: "run-002" });
    expect(lines).toContain("    nothing changed by offer 3");
  });
});
