import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, hashJson, list } from "../contract/index.ts";
import {
  type LedgerEvent,
  type LedgerEventOf,
  MemoryLedger,
  type PopulationOf,
  populationKey,
  type Reason,
} from "../ledger/index.ts";
import { editDistance, listDiff } from "./change.ts";
import { formatRate, formatStats } from "./format.ts";
import { statsOf } from "./stats.ts";
import { CLIENT_CALLOUT, type PopulationStats, type StatsReport } from "./types.ts";

type Finding = LedgerEventOf<"offer_made">["validation"]["findings"][number];
type Citations = LedgerEventOf<"offer_made">["draft"]["citations"];
type Review = LedgerEventOf<"reviewed">;

const agent = { kind: "agent" } as const;
const person = { kind: "person", name: "reviewer-one" } as const;
const automated = { kind: "automated", name: "eval-reviewer" } as const;

const BASE = Date.parse("2026-08-01T09:00:00Z");

/** Minutes after the fixed start of every synthetic run, as ISO 8601. */
function minutes(n: number): string {
  return new Date(BASE + n * 60_000).toISOString();
}

interface RunOptions extends Partial<PopulationOf> {
  readonly stillpoint?: string;
  readonly idleLimitHours?: number;
  readonly at?: number;
}

/**
 * One synthetic run's events, built in order with each event's seq tracked, so a test reads as
 * the run's story: offer, submit, review, settle.
 */
class RunBuilder {
  readonly runId: string;
  readonly events: LedgerEvent[] = [];
  #minute: number;

  constructor(runId: string, options: RunOptions = {}) {
    this.runId = runId;
    this.#minute = options.at ?? 0;
    const contract = options.contract ?? { name: "toy", version: 1 };
    const keyed: PopulationOf = {
      contract,
      ...(options.client && { client: options.client }),
      ...(options.fulfiller && { fulfiller: options.fulfiller }),
      ...(options.label !== undefined && { label: options.label }),
    };
    this.events.push({
      type: "run_started",
      runId,
      at: minutes(this.#minute),
      by: agent,
      contract,
      stillpoint: options.stillpoint ?? "0.1.0",
      input: { tripId: "trip-001" },
      ...(options.client && { client: options.client }),
      ...(options.fulfiller && { fulfiller: options.fulfiller }),
      ...(options.label !== undefined && { label: options.label }),
      population: populationKey(keyed),
      blockedSubmitLimit: 3,
      idleLimitHours: options.idleLimitHours ?? 24,
    });
  }

  /** Appends an event a minute after the last, and returns its seq. */
  #push(event: LedgerEvent): number {
    this.events.push(event);
    return this.events.length;
  }

  #next(): string {
    this.#minute += 1;
    return minutes(this.#minute);
  }

  /** Moves the run's clock, so its next event lands this many minutes after the start. */
  wait(untilMinute: number): this {
    this.#minute = untilMinute;
    return this;
  }

  offer(
    values: Record<string, unknown>,
    options: {
      readonly by?: LedgerEvent["by"];
      readonly findings?: readonly Finding[];
      readonly citations?: Citations;
      readonly supplied?: readonly string[];
    } = {},
  ): number {
    const draft = { values: values as Record<string, never>, citations: options.citations ?? {} };
    return this.#push({
      type: "offer_made",
      runId: this.runId,
      at: this.#next(),
      by: options.by ?? agent,
      sent: draft,
      supplied: (options.supplied ?? []).map((sourceId) => ({
        sourceId,
        content: `Text for ${sourceId}.`,
        contentHash: hashJson(`Text for ${sourceId}.`),
      })),
      draft,
      validation: {
        outcome: options.findings?.some((f) => f.severity === "blocker") ? "invalid" : "valid",
        findings: [...(options.findings ?? [])],
        missing: [],
      },
    });
  }

  refused(): number {
    return this.#push({
      type: "offer_refused",
      runId: this.runId,
      at: this.#next(),
      by: agent,
      sent: null,
      error: "Not an offer.",
    });
  }

  submit(offerSeq: number, result: "blocked" | "review" | "settled", reasons: Reason[] = []) {
    return this.#push({
      type: "submitted",
      runId: this.runId,
      at: this.#next(),
      by: agent,
      mode: "complete",
      offerSeq,
      result,
      reasons,
    });
  }

  review(
    action: Review["action"],
    options: {
      readonly by?: Review["by"];
      readonly offerSeq?: number;
      readonly verdicts?: Review["verdicts"];
      readonly changes?: Review["changes"];
    } = {},
  ): number {
    return this.#push({
      type: "reviewed",
      runId: this.runId,
      at: this.#next(),
      by: options.by ?? person,
      action,
      ...(options.offerSeq === undefined ? {} : { offerSeq: options.offerSeq }),
      verdicts: [...(options.verdicts ?? [])],
      changes: [...(options.changes ?? [])],
      ...(action === "reject" ? { reason: "Not usable." } : {}),
    });
  }

  settle(offerSeq: number, values: Record<string, unknown>, via: "submitted" | "reviewed") {
    const viaSeq = this.events.length;
    return this.#push({
      type: "settled",
      runId: this.runId,
      at: this.#next(),
      by: via === "submitted" ? agent : person,
      offerSeq,
      values: values as Record<string, never>,
      via: { type: via, seq: viaSeq },
    });
  }

  /** An agent offer settled by a clean submit, with no review. */
  settledClean(values: Record<string, unknown>): this {
    const offer = this.offer(values);
    this.submit(offer, "settled");
    this.settle(offer, values, "submitted");
    return this;
  }

  /** An agent offer a reviewer approved as it stood. */
  approved(values: Record<string, unknown>, by: Review["by"] = person): this {
    const offer = this.offer(values);
    this.submit(offer, "review", [{ kind: "assist" }]);
    this.review("approve", { by, offerSeq: offer });
    this.settle(offer, values, "reviewed");
    return this;
  }

  /** An agent offer a reviewer corrected to `after`, recording each changed field's change. */
  corrected(
    before: Record<string, unknown>,
    after: Record<string, unknown>,
    by: Review["by"] = person,
  ): this {
    const offer = this.offer(before);
    this.submit(offer, "review", [{ kind: "assist" }]);
    const changed = Object.keys(after).filter(
      (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
    );
    const merged = { ...before, ...after };
    const correction = this.offer(merged, { by });
    this.review("correct", {
      by,
      offerSeq: correction,
      changes: changed.map((field) => ({
        field,
        ...(Object.hasOwn(before, field) ? { before: before[field] as never } : {}),
        after: after[field] as never,
      })),
    });
    this.settle(correction, merged, "reviewed");
    return this;
  }
}

function finding(
  checkId: string,
  path: string[],
  severity: Finding["severity"] = "blocker",
  checkKind: Finding["checkKind"] = "contract",
): Finding {
  return { checkId, checkKind, severity, path, message: `${checkId} fired.` };
}

/** A ledger holding the runs, appended in the order given. */
async function ledgerOf(...runs: RunBuilder[]): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  for (const run of runs) for (const event of run.events) await ledger.append(event);
  return ledger;
}

/** Thirty hours after the synthetic runs start: past a 24-hour idle limit for the oldest. */
const AT = minutes(30 * 60);

async function report(runs: RunBuilder[], options: Partial<Parameters<typeof statsOf>[1]> = {}) {
  return statsOf(await ledgerOf(...runs), { at: AT, ...options });
}

function only(stats: StatsReport): PopulationStats {
  expect(stats.populations).toHaveLength(1);
  const [population] = stats.populations;
  if (population === undefined) throw new Error("no population");
  return population;
}

function fieldOf(stats: PopulationStats, field: string) {
  const found = stats.fields.find((f) => f.field === field);
  if (found === undefined) throw new Error(`no field ${field}`);
  return found;
}

const toy = defineContract({
  name: "toy",
  version: 1,
  source: import.meta.url,
  description: "A synthetic contract for the stats tests.",
  input: z.object({ tripId: z.string() }),
  fields: {
    balances: derived(z.record(z.string(), z.number())),
    total: derived(z.number()),
    payer: extracted(z.string()),
    lines: list({ sku: extracted(z.string()), note: derived(z.string()) }),
  },
  checks: [
    { id: "sum", severity: "blocker", covers: ["balances", "total"], run: () => [] },
    { id: "round", severity: "flag", covers: ["total"], run: () => [] },
  ],
});

describe("outcome mix", () => {
  it("puts each run in one place, and tells abandoned from open at the instant read", async () => {
    const exhausted = new RunBuilder("run-005");
    const firstTry = exhausted.offer({ total: 1 }, { findings: [finding("sum", ["total"])] });
    exhausted.submit(firstTry, "blocked");
    exhausted.submit(firstTry, "blocked");
    exhausted.submit(firstTry, "review", [{ kind: "exhausted", blockedSubmits: 3, limit: 3 }]);

    const rejected = new RunBuilder("run-003");
    rejected.submit(rejected.offer({ total: 1 }), "review", [{ kind: "assist" }]);
    rejected.review("reject");

    const waiting = new RunBuilder("run-004");
    waiting.submit(waiting.offer({ total: 1 }), "review", [{ kind: "assist" }]);

    const unsettledCorrection = new RunBuilder("run-006");
    unsettledCorrection.submit(unsettledCorrection.offer({ total: 1 }), "review", [
      { kind: "assist" },
    ]);
    unsettledCorrection.review("correct", {
      offerSeq: unsettledCorrection.offer({ total: 2 }, { by: person }),
    });

    const recentBlocked = new RunBuilder("run-007", { at: 20 * 60 });
    recentBlocked.submit(recentBlocked.offer({ total: 1 }), "blocked");

    const recentOpen = new RunBuilder("run-008", { at: 20 * 60 });
    recentOpen.offer({ total: 1 });

    const staleOpen = new RunBuilder("run-009");
    staleOpen.offer({ total: 1 });

    const staleBlocked = new RunBuilder("run-010");
    staleBlocked.submit(staleBlocked.offer({ total: 1 }), "blocked");

    // Exactly at its idle limit, not past it: still open.
    const onTheLimit = new RunBuilder("run-011", { at: 29 * 60, idleLimitHours: 1 });
    // Its own limit is shorter than the others', and it has passed it.
    const shortLimit = new RunBuilder("run-012", { at: 28 * 60, idleLimitHours: 1 });

    const stats = only(
      await report([
        new RunBuilder("run-001").settledClean({ total: 1 }),
        new RunBuilder("run-002").approved({ total: 1 }),
        rejected,
        waiting,
        exhausted,
        unsettledCorrection,
        recentBlocked,
        recentOpen,
        staleOpen,
        staleBlocked,
        onTheLimit,
        shortLimit,
      ]),
    );
    expect(stats.outcomes).toEqual({
      settledWithoutReview: 1,
      settledWithChain: 0,
      settledAfterReview: 1,
      rejected: 1,
      exhausted: 1,
      inReview: 2,
      stillBlocked: 1,
      open: 2,
      abandoned: 3,
    });
    expect(Object.values(stats.outcomes).reduce((a, b) => a + b, 0)).toBe(stats.runs);
  });

  it("counts a clean run held for its chain apart, once another run of the chain was reviewed", async () => {
    /** Marks the run's settlement as one of the chain's, as the loop appends them together. */
    const inChain = (run: RunBuilder, chain: string[]) => {
      const last = run.events.at(-1);
      if (last?.type !== "settled") throw new Error(`${run.runId} hasn't settled`);
      run.events[run.events.length - 1] = { ...last, chain };
      return run;
    };
    const reviewed = ["run-001", "run-002"];
    const unread = ["run-003", "run-004"];
    const stats = only(
      await report([
        inChain(new RunBuilder("run-001").settledClean({ total: 1 }), reviewed),
        inChain(new RunBuilder("run-002").approved({ total: 1 }), reviewed),
        // A clean chain at auto: nobody read any of it.
        inChain(new RunBuilder("run-003").settledClean({ total: 1 }), unread),
        inChain(new RunBuilder("run-004").settledClean({ total: 1 }), unread),
        new RunBuilder("run-005").settledClean({ total: 1 }),
      ]),
    );
    expect(stats.outcomes).toMatchObject({
      settledWithoutReview: 3,
      settledWithChain: 1,
      settledAfterReview: 1,
    });
  });

  it("never abandons a run waiting for a person, however long it waits", async () => {
    const waiting = new RunBuilder("run-001", { idleLimitHours: 1 });
    waiting.submit(waiting.offer({ total: 1 }), "review", [{ kind: "assist" }]);
    const stats = only(await report([waiting], { at: minutes(1000 * 60) }));
    expect(stats.outcomes.inReview).toBe(1);
    expect(stats.outcomes.abandoned).toBe(0);
  });
});

describe("first-offer pass rate and offers per settlement", () => {
  it("judges each run by its first agent offer, and counts only agent offers made", async () => {
    const retried = new RunBuilder("run-001");
    const bad = retried.offer({ total: 1 }, { findings: [finding("sum", ["total"])] });
    retried.submit(bad, "blocked");
    retried.refused();
    const good = retried.offer({ total: 2 });
    retried.submit(good, "settled");
    retried.settle(good, { total: 2 }, "submitted");

    const flagged = new RunBuilder("run-004");
    flagged.offer({ total: 3 }, { findings: [finding("round", ["total"], "flag")] });

    const stats = only(
      await report([
        retried,
        new RunBuilder("run-002").settledClean({ total: 1 }),
        new RunBuilder("run-003"),
        flagged,
        new RunBuilder("run-005").corrected({ total: 1 }, { total: 2 }),
      ]),
    );
    expect(stats.firstOfferPassRate).toEqual({ count: 3, of: 4 });
    // 2 + 1 + 1 agent offers over three settled runs; the refusal and the correction don't count.
    expect(stats.offersPerSettlement).toBeCloseTo(4 / 3);
  });

  it("leaves offers per settlement undefined when nothing settled", async () => {
    const stats = only(await report([new RunBuilder("run-001")]));
    expect(stats.offersPerSettlement).toBeUndefined();
    expect(stats.firstOfferPassRate).toEqual({ count: 0, of: 0 });
  });
});

describe("findings by check and field", () => {
  function runs() {
    const first = new RunBuilder("run-001");
    first.offer(
      { total: 1 },
      {
        findings: [
          finding("sum", ["balances.alice", "balances.bob", "total"]),
          finding("schema", ["total"], "blocker", "builtin"),
        ],
      },
    );
    first.offer({ total: 1 }, { findings: [finding("sum", ["balances.carol"])] });
    // A person's correction is judged too, but it isn't the agent's work.
    first.offer({ total: 1 }, { by: person, findings: [finding("sum", ["total"])] });

    const second = new RunBuilder("run-002");
    second.offer(
      { total: 1 },
      {
        findings: [
          finding("sum", ["balances.alice", "balances.bob"]),
          finding("tone", ["note"], "flag", "judgment"),
        ],
      },
    );
    return [first, second];
  }

  it("counts each top-level field once per finding, over agent offers, listing what fired", async () => {
    const row = (
      checkId: string,
      checkKind: string,
      severity: string,
      field: string,
      findings: number,
      runs: number,
    ) => ({ checkId, checkKind, severity, field, findings, runs });
    expect(only(await report(runs())).findings).toEqual([
      row("schema", "builtin", "blocker", "total", 1, 1),
      row("sum", "contract", "blocker", "balances", 3, 2),
      row("sum", "contract", "blocker", "total", 1, 1),
      row("tone", "judgment", "flag", "note", 1, 1),
    ]);
  });

  it("lists every declared check at each field it can fire on when the contract is given", async () => {
    const rows = only(await report(runs(), { contracts: [toy] })).findings.map(
      (row) =>
        `${row.checkKind} ${row.severity} ${row.checkId} ${row.field} ${row.findings}/${row.runs}`,
    );
    expect(rows).toEqual([
      "builtin blocker schema balances 0/0",
      "builtin blocker schema total 1/1",
      "builtin blocker schema payer 0/0",
      "builtin blocker schema lines 0/0",
      "builtin blocker cites_recorded_source balances 0/0",
      "builtin blocker cites_recorded_source total 0/0",
      "builtin blocker cites_recorded_source payer 0/0",
      "builtin blocker cites_recorded_source lines 0/0",
      "builtin blocker extracted_matches_source payer 0/0",
      "builtin blocker extracted_matches_source lines 0/0",
      "builtin flag derived_has_citation balances 0/0",
      "builtin flag derived_has_citation total 0/0",
      "builtin flag derived_has_citation lines 0/0",
      "contract blocker sum balances 3/2",
      "contract blocker sum total 1/1",
      "contract flag round total 0/0",
      // Fired, but not declared by the contract given: kept, after the declared rows.
      "judgment flag tone note 1/1",
    ]);
  });

  it("uses a contract's declarations only for the version its runs were under", async () => {
    const other = defineContract({ ...toy, version: 2 });
    const stats = only(await report(runs(), { contracts: [other] }));
    expect(stats.findings.map((row) => row.checkId)).toEqual(["schema", "sum", "sum", "tone"]);
  });
});

describe("populations from clients we don't control", () => {
  const client = (name: string, version: string) => ({ name, version });

  it("groups by client name, major version and label, each with the call-out", async () => {
    const stats = await report([
      new RunBuilder("run-001", { client: client("desk-client", "1.2.0"), label: "trial" }),
      new RunBuilder("run-002", { client: client("desk-client", "1.3.0"), label: "trial" }),
      new RunBuilder("run-003", { client: client("desk-client", "2.0.0"), label: "trial" }),
      new RunBuilder("run-004", { client: client("desk-client", "1.2.0"), label: "nightly" }),
      new RunBuilder("run-005", { client: client("other-client", "1.2.0"), label: "trial" }),
      new RunBuilder("run-006", { client: client("desk-client", "1.2.0") }),
      new RunBuilder("run-007", {
        fulfiller: { name: "scripted", version: 2, configHash: "abc123" },
        label: "trial",
      }),
      new RunBuilder("run-008"),
    ]);
    const desk = (major: string, versions: string[], label?: string) => ({
      kind: "client",
      name: "desk-client",
      major,
      ...(label === undefined ? {} : { label }),
      versions,
    });
    expect(
      stats.populations.map(({ population, runs, source, callout }) => ({
        population,
        runs,
        source,
        callout,
      })),
    ).toEqual([
      {
        population: "toy@1 client=desk-client@1 label=trial",
        runs: 2,
        source: desk("1", ["1.2.0", "1.3.0"], "trial"),
        callout: CLIENT_CALLOUT,
      },
      {
        population: "toy@1 client=desk-client@2 label=trial",
        runs: 1,
        source: desk("2", ["2.0.0"], "trial"),
        callout: CLIENT_CALLOUT,
      },
      {
        population: "toy@1 client=desk-client@1 label=nightly",
        runs: 1,
        source: desk("1", ["1.2.0"], "nightly"),
        callout: CLIENT_CALLOUT,
      },
      {
        population: "toy@1 client=other-client@1 label=trial",
        runs: 1,
        source: {
          kind: "client",
          name: "other-client",
          major: "1",
          label: "trial",
          versions: ["1.2.0"],
        },
        callout: CLIENT_CALLOUT,
      },
      {
        population: "toy@1 client=desk-client@1",
        runs: 1,
        source: desk("1", ["1.2.0"]),
        callout: CLIENT_CALLOUT,
      },
      {
        population: "toy@1 fulfiller=scripted@2#abc123 label=trial",
        runs: 1,
        source: {
          kind: "fulfiller",
          name: "scripted",
          version: 2,
          configHash: "abc123",
          label: "trial",
        },
        callout: undefined,
      },
      { population: "toy@1", runs: 1, source: { kind: "direct" }, callout: undefined },
    ]);
  });

  it("counts the minor version as major while the major is 0", async () => {
    const stats = await report([
      new RunBuilder("run-001", { client: client("desk-client", "0.3.1") }),
      new RunBuilder("run-002", { client: client("desk-client", "0.3.4") }),
      new RunBuilder("run-003", { client: client("desk-client", "0.4.0") }),
    ]);
    expect(stats.populations.map((p) => [p.population, p.source])).toEqual([
      [
        "toy@1 client=desk-client@0.3",
        { kind: "client", name: "desk-client", major: "0.3", versions: ["0.3.1", "0.3.4"] },
      ],
      [
        "toy@1 client=desk-client@0.4",
        { kind: "client", name: "desk-client", major: "0.4", versions: ["0.4.0"] },
      ],
    ]);
  });

  it("warns when one population pools several full client versions, naming them", async () => {
    const [pooled, single] = (
      await report([
        new RunBuilder("run-001", { client: client("desk-client", "1.2.0") }),
        new RunBuilder("run-002", { client: client("desk-client", "1.3.0") }),
        new RunBuilder("run-003", { client: client("desk-client", "1.2.0") }),
        new RunBuilder("run-004", { client: client("desk-client", "2.0.0") }),
      ])
    ).populations;
    expect(pooled?.warnings).toEqual([
      "Runs here carry 2 versions of desk-client (1.2.0, 1.3.0), pooled under 1: a minor-version change is in these numbers.",
    ]);
    expect(single?.warnings).toEqual([]);
  });
});

describe("warnings", () => {
  it("warns when one population's runs were recorded under more than one stillpoint", async () => {
    const stats = only(
      await report([
        new RunBuilder("run-001", { stillpoint: "0.1.0" }),
        new RunBuilder("run-002", { stillpoint: "0.2.0" }),
        new RunBuilder("run-003", { stillpoint: "0.1.0" }),
      ]),
    );
    expect(stats.warnings).toEqual([
      "Runs here were recorded under 2 stillpoint versions (0.1.0, 0.2.0); a change to validation changes findings, so they may not compare.",
    ]);
  });
});

describe("reviews by a person and by an automated reviewer", () => {
  type Verdicts = Review["verdicts"];
  const verdict = (checkId: string, v: "right" | "wrong"): Verdicts[number] => ({
    checkId,
    path: ["total"],
    verdict: v,
  });

  function flagged(runId: string, by: Review["by"], verdicts: Verdicts): RunBuilder {
    const values = { total: 100, payer: "alpha" };
    const run = new RunBuilder(runId);
    const offer = run.offer(values, { findings: [finding("round", ["total"], "flag")] });
    run.submit(offer, "review", [{ kind: "flag", finding: finding("round", ["total"], "flag") }]);
    run.review("approve", { by, offerSeq: offer, verdicts });
    run.settle(offer, values, "reviewed");
    return run;
  }

  it("keeps automated reviews apart from persons' in every count", async () => {
    const values = { total: 100, payer: "alpha" };
    const stats = only(
      await report([
        new RunBuilder("run-001").approved(values),
        new RunBuilder("run-002").corrected(values, { total: 120 }),
        new RunBuilder("run-003").corrected(values, { total: 90 }, automated),
        new RunBuilder("run-004").approved(values, automated),
        new RunBuilder("run-005").settledClean(values),
        flagged("run-006", person, [verdict("round", "wrong")]),
        flagged("run-007", automated, [verdict("round", "right")]),
        flagged("run-008", person, [verdict("round", "right"), verdict("sum", "right")]),
      ]),
    );
    expect(fieldOf(stats, "total")).toMatchObject({
      person: { reviewed: 4, corrected: 1 },
      automated: { reviewed: 3, corrected: 1 },
    });
    expect(fieldOf(stats, "payer")).toMatchObject({
      person: { reviewed: 4, corrected: 0 },
      automated: { reviewed: 3, corrected: 0 },
    });
    expect(stats.reviewRate).toEqual({
      person: { count: 4, of: 8 },
      automated: { count: 3, of: 8 },
    });
    expect(stats.cases).toEqual({ person: 4, automated: 3 });
    expect(stats.flagVerdicts).toEqual([
      { checkId: "round", right: 1, wrong: 1 },
      { checkId: "sum", right: 1, wrong: 0 },
    ]);
    // The automated correction is not a change a person made.
    expect(fieldOf(stats, "total").changes.number).toEqual({ count: 1, deltas: [20] });
  });

  it("reports the rung and leaves spot checks not applicable while never at auto", async () => {
    const stats = only(await report([new RunBuilder("run-001")]));
    expect(stats.rung).toBe("assist");
    expect(stats.spotChecks).toBe("not_applicable");
  });

  describe("spot checks once at auto", () => {
    const POPULATION = "toy@1";

    /** A clean run at auto that went to a person as a spot check, and what came of it. */
    function spotCheck(
      runId: string,
      outcome: "approve" | "correct" | "reject" | "waiting",
      by: Review["by"] = person,
    ): RunBuilder {
      const run = new RunBuilder(runId);
      const offer = run.offer({ total: 100 });
      run.submit(offer, "review", [{ kind: "spot_check", every: 20 }]);
      if (outcome === "approve") {
        run.review("approve", { by, offerSeq: offer });
        run.settle(offer, { total: 100 }, "reviewed");
      } else if (outcome === "correct") {
        const correction = run.offer({ total: 120 }, { by });
        run.review("correct", {
          by,
          offerSeq: correction,
          changes: [{ field: "total", before: 100, after: 120 }],
        });
        run.settle(correction, { total: 120 }, "reviewed");
      } else if (outcome === "reject") {
        run.review("reject", { by, offerSeq: offer });
      }
      return run;
    }

    function runs(): RunBuilder[] {
      return [
        new RunBuilder("run-001").settledClean({ total: 100 }),
        spotCheck("run-002", "approve"),
        spotCheck("run-003", "correct"),
        spotCheck("run-004", "reject"),
        // Not a person's look, and not judged yet: neither counts.
        spotCheck("run-005", "correct", automated),
        spotCheck("run-006", "waiting"),
        // Corrected, but sent to review for another reason than a spot check.
        new RunBuilder("run-007").corrected({ total: 100 }, { total: 90 }),
      ];
    }

    async function decide(ledger: MemoryLedger, action: "promote" | "demote"): Promise<void> {
      const content = { population: POPULATION, note: "A synthetic case." };
      await ledger.decide({
        type: "decided",
        population: POPULATION,
        at: minutes(20 * 60),
        by: person,
        action,
        from: action === "promote" ? "assist" : "auto",
        to: action === "promote" ? "auto" : "assist",
        reason: "A synthetic decision.",
        case: { hash: hashJson(content), content },
      });
    }

    it("counts corrections and rejections among a person's spot checks while at auto", async () => {
      const ledger = await ledgerOf(...runs());
      expect(only(await statsOf(ledger, { at: AT })).spotChecks).toBe("not_applicable");

      await decide(ledger, "promote");
      const stats = only(await statsOf(ledger, { at: AT }));
      expect(stats.rung).toBe("auto");
      expect(stats.spotChecks).toEqual({ count: 2, of: 3 });
      expect(formatStats(await statsOf(ledger, { at: AT }))).toContain(
        "  Spot-check corrections    2 of 3 (67%)",
      );
    });

    it("keeps counting after a demotion, and shows none judged yet as none, not zero", async () => {
      const ledger = await ledgerOf(...runs());
      await decide(ledger, "promote");
      await decide(ledger, "demote");
      const stats = only(await statsOf(ledger, { at: AT }));
      expect(stats.rung).toBe("assist");
      expect(stats.spotChecks).toEqual({ count: 2, of: 3 });

      const fresh = await ledgerOf(new RunBuilder("run-001").settledClean({ total: 100 }));
      await decide(fresh, "promote");
      expect(only(await statsOf(fresh, { at: AT })).spotChecks).toEqual({ count: 0, of: 0 });
      expect(formatStats(await statsOf(fresh, { at: AT }))).toContain(
        "  Spot-check corrections    none",
      );
    });
  });
});

describe("kinds of change", () => {
  it("tells numbers, text, lists, filled values and other changes apart", async () => {
    const before = { total: 100, payer: "kitten", tags: ["a", "b", "b"], paid: true, count: 2 };
    const unchanged = new RunBuilder("run-004");
    const offer = unchanged.offer({ total: 7 });
    unchanged.submit(offer, "review", [{ kind: "assist" }]);
    const correction = unchanged.offer({ total: 7 }, { by: person });
    unchanged.review("correct", {
      offerSeq: correction,
      changes: [{ field: "total", before: 7, after: 7 }],
    });
    unchanged.settle(correction, { total: 7 }, "reviewed");

    const stats = only(
      await report([
        new RunBuilder("run-001").corrected(before, {
          total: 120,
          payer: "sitting",
          tags: ["b", "c"],
          paid: false,
          count: "two",
          note: "Filled in.",
        }),
        new RunBuilder("run-002").corrected({ total: 50 }, { total: 40 }),
        new RunBuilder("run-003").corrected(
          { tags: [{ sku: "a" }] },
          { tags: [{ sku: "a" }, { sku: "b" }] },
        ),
        unchanged,
      ]),
    );
    expect(fieldOf(stats, "total").changes.number).toEqual({ count: 2, deltas: [20, -10] });
    expect(fieldOf(stats, "payer").changes.text).toEqual({ count: 1, charsChanged: [3] });
    expect(fieldOf(stats, "tags").changes.list).toEqual({ count: 2, added: 2, removed: 2 });
    expect(fieldOf(stats, "note").changes.filled).toBe(1);
    expect(fieldOf(stats, "paid").changes.other).toBe(1);
    expect(fieldOf(stats, "count").changes.other).toBe(1);
  });

  it("measures text by edit distance and lists as multisets", () => {
    expect(editDistance("kitten", "sitting")).toBe(3);
    expect(editDistance("", "abc")).toBe(3);
    expect(editDistance("same", "same")).toBe(0);
    expect(editDistance("a\u{1F600}b", "ab")).toBe(1);
    expect(listDiff([1, 2, 2], [2, 3])).toEqual({ added: 1, removed: 2 });
    expect(listDiff([{ a: 1, b: 2 }], [{ b: 2, a: 1 }])).toEqual({ added: 0, removed: 0 });
    expect(listDiff(["x", "y"], ["y", "x"])).toEqual({ added: 0, removed: 0 });
  });
});

describe("convergence curves", () => {
  it("windows a field's persons' reviews in run start order, keeping the last partial", async () => {
    const runs: RunBuilder[] = [];
    for (let i = 1; i <= 23; i++) {
      const runId = `run-${String(i).padStart(3, "0")}`;
      runs.push(
        i % 5 === 0
          ? new RunBuilder(runId).corrected({ total: 1 }, { total: 2 })
          : new RunBuilder(runId).approved({ total: 1 }),
      );
      // Automated reviews and clean settlements are not on a person's curve.
      if (i === 7) {
        runs.push(new RunBuilder("run-bot").corrected({ total: 1 }, { total: 3 }, automated));
      }
      if (i === 8) runs.push(new RunBuilder("run-clean").settledClean({ total: 1 }));
    }
    const stats = only(await report(runs));
    expect(fieldOf(stats, "total").curve).toEqual([
      { count: 2, of: 10 },
      { count: 2, of: 10 },
      { count: 0, of: 3 },
    ]);
  });

  it("gives each field a person-corrected rate per contract version, by source", async () => {
    const desk = { name: "desk-client", version: "1.2.0" };
    const v1 = { contract: { name: "toy", version: 1 }, client: desk, label: "trial" };
    const v2 = { contract: { name: "toy", version: 2 }, client: desk, label: "trial" };
    const stats = await report([
      new RunBuilder("run-001", v1).corrected({ total: 1, payer: "a" }, { total: 2 }),
      new RunBuilder("run-002", v1).approved({ total: 1, payer: "a" }),
      new RunBuilder("run-003", v2).approved({ total: 1, payer: "a" }),
      new RunBuilder("run-004", v2).corrected({ total: 1, payer: "a" }, { payer: "b" }),
      new RunBuilder("run-005", { contract: { name: "toy", version: 2 } }).approved({ total: 1 }),
    ]);
    const client = "client=desk-client@1 label=trial";
    // Without the contract, fields come in name order.
    expect(stats.versionCurves).toEqual([
      {
        contract: "toy",
        source: client,
        field: "payer",
        versions: [
          { version: 1, corrected: { count: 0, of: 2 } },
          { version: 2, corrected: { count: 1, of: 2 } },
        ],
      },
      {
        contract: "toy",
        source: client,
        field: "total",
        versions: [
          { version: 1, corrected: { count: 1, of: 2 } },
          { version: 2, corrected: { count: 0, of: 2 } },
        ],
      },
      {
        contract: "toy",
        source: "",
        field: "total",
        versions: [{ version: 2, corrected: { count: 0, of: 1 } }],
      },
    ]);
  });
});

describe("supplied-only values", () => {
  it("counts a settled value whose citations at or under its path all name supplied text", async () => {
    const values = { payer: "alpha", total: 100, lines: [{ sku: "sku-001" }, { sku: "sku-002" }] };
    const first = new RunBuilder("run-001");
    const offer = first.offer(values, {
      supplied: ["note-1"],
      citations: {
        payer: [{ source: "note-1" }],
        total: [{ source: "get_trip-1", at: "total" }, { source: "note-1" }],
        "lines.0.sku": [{ source: "note-1" }],
        "lines.1.sku": [{ source: "note-1" }],
      },
    });
    first.submit(offer, "settled");
    first.settle(offer, values, "submitted");

    const second = new RunBuilder("run-002");
    const supplied = second.offer({ payer: "alpha" }, { supplied: ["note-2"] });
    second.submit(supplied, "blocked");
    // The settled offer is a later one, citing text an earlier offer supplied.
    const later = second.offer(values, {
      citations: {
        payer: [{ source: "note-2" }],
        "lines.0.sku": [{ source: "note-2" }],
        "lines.1.sku": [{ source: "get_trip-1" }],
      },
    });
    second.submit(later, "settled");
    second.settle(later, values, "submitted");

    const pending = new RunBuilder("run-003");
    pending.offer(values, { supplied: ["note-3"], citations: { payer: [{ source: "note-3" }] } });

    const stats = only(await report([first, second, pending]));
    expect(fieldOf(stats, "payer").suppliedOnly).toEqual({ count: 2, of: 2 });
    expect(fieldOf(stats, "total").suppliedOnly).toEqual({ count: 0, of: 2 });
    expect(fieldOf(stats, "lines").suppliedOnly).toEqual({ count: 1, of: 2 });
  });
});

/**
 * A run as replay records one: in the replay population of the run's own, marked with the case
 * it fills again. Replay runs are never reviewed, so this one ends at its submit.
 */
function replayOf(run: RunBuilder): RunBuilder {
  const [start] = run.events;
  if (start?.type !== "run_started") throw new Error("A run starts with run_started");
  run.events[0] = {
    ...start,
    population: `${start.population} replay`,
    replayOf: { runId: "run-001", reviewSeq: 4, version: 1 },
  };
  return run;
}

describe("statsOf", () => {
  it("counts no replay run, whatever population is asked for", async () => {
    const live = new RunBuilder("run-001").approved({ total: 2 });
    const replay = replayOf(new RunBuilder("replay-run-001-4"));
    replay.submit(replay.offer({ total: 3 }), "review", [{ kind: "assist" }]);
    const ledger = await ledgerOf(live, replay);

    const stats = await statsOf(ledger, { at: AT });
    expect(stats.populations.map((p) => [p.population, p.runs])).toEqual([["toy@1", 1]]);
    expect((await statsOf(ledger, { at: AT, population: "toy@1 replay" })).populations).toEqual([]);
  });

  it("reads one population when asked, and reports the instant it read", async () => {
    const stats = await report(
      [
        new RunBuilder("run-001"),
        new RunBuilder("run-002", { label: "trial" }),
        new RunBuilder("run-003"),
      ],
      { population: "toy@1 label=trial" },
    );
    expect(stats.at).toBe(AT);
    expect(stats.populations.map((p) => [p.population, p.runs])).toEqual([
      ["toy@1 label=trial", 1],
    ]);
  });

  it("lists the contract's fields first, in its order, then any others seen", async () => {
    const stats = only(
      await report([new RunBuilder("run-001").settledClean({ extra: 1, total: 2 })], {
        contracts: [toy],
      }),
    );
    expect(stats.fields.map((f) => f.field)).toEqual([
      "balances",
      "total",
      "payer",
      "lines",
      "extra",
    ]);
  });

  it("refuses an instant that isn't one", async () => {
    await expect(statsOf(new MemoryLedger(), { at: "yesterday" })).rejects.toThrow("yesterday");
  });
});

describe("formatStats", () => {
  it("shows a client population with the call-out, as labeled, and rates as n of m", async () => {
    const desk = { client: { name: "desk-client", version: "1.2.0" }, label: "trial" };
    const lines = formatStats(
      await report([
        new RunBuilder("run-001", desk).corrected({ total: 100 }, { total: 120 }),
        new RunBuilder("run-002", desk).approved({ total: 100 }),
        new RunBuilder("run-003", desk).settledClean({ total: 100 }),
      ]),
    );
    expect(lines).toEqual([
      `Stats at ${AT}`,
      "",
      "toy@1 client=desk-client@1 label=trial",
      "  contract  toy@1",
      "  source    client desk-client 1, label trial, as labeled (versions seen: 1.2.0)",
      `  ${CLIENT_CALLOUT}`,
      "  runs      3, at assist",
      "",
      "  Outcomes",
      "    settled without review  1",
      "    settled with its chain  0",
      "    settled after review    2",
      "    rejected                0",
      "    exhausted               0",
      "    in review               0",
      "    still blocked           0",
      "    open                    0",
      "    abandoned               0",
      "",
      "  First-offer pass rate     3 of 3 (100%)",
      "  Offers per settlement     1",
      "  Reviewed by a person      2 of 3 (67%)",
      "  Reviewed automatically    0 of 3 (0%)",
      "  Labeled cases             2 by a person, 0 automated",
      "  Spot-check corrections    not applicable: never at auto",
      "",
      "  Findings by check and field",
      "    none",
      "",
      "  Fields",
      "    total",
      "      corrected by a person   1 of 2 (50%)",
      "      corrected automatically none",
      "      supplied-only           0 of 3 (0%)",
      "      changes                 1 number (+20)",
      "      curve                   1 of 2 (50%)",
      "",
      "  Flag verdicts by a person",
      "    none",
      "",
      "  Readings, suggestions only: none changes the contract by itself",
      "    none",
      "    not worked out: fields corrected with no check covering them. No contracts were given, so which fields no check covers can't be worked out; give toy@1.",
    ]);
  });

  it("shows the curves across versions, and a population's warnings", async () => {
    const lines = formatStats(
      await report([
        new RunBuilder("run-001", { stillpoint: "0.1.0" }).corrected({ total: 1 }, { total: 2 }),
        new RunBuilder("run-002", { stillpoint: "0.2.0" }),
        new RunBuilder("run-003", { contract: { name: "toy", version: 2 } }).approved({
          total: 1,
        }),
      ]),
    );
    expect(lines).toContain(
      "  warning: Runs here were recorded under 2 stillpoint versions (0.1.0, 0.2.0); a change to validation changes findings, so they may not compare.",
    );
    expect(lines.slice(-2)).toEqual([
      "Corrected by a person, across versions",
      "  toy  total  v1 1 of 1 (100%), v2 0 of 1 (0%)",
    ]);
  });

  it("formats a rate, and an empty one as none", () => {
    expect(formatRate({ count: 1, of: 3 })).toBe("1 of 3 (33%)");
    expect(formatRate({ count: 0, of: 0 })).toBe("none");
  });

  it("says when the ledger has no runs", async () => {
    expect(formatStats(await report([]))).toEqual([`No runs in the ledger at ${AT}.`]);
  });
});
