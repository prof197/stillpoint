import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, hashJson } from "../../contract/index.ts";
import {
  type Ledger,
  type LedgerEvent,
  type LedgerEventOf,
  MemoryLedger,
  type ReadonlyLedger,
  type Reason,
  readOnly,
} from "../../ledger/index.ts";
import { formatStats } from "../format.ts";
import { statsOf } from "../stats.ts";
import { readingsOf } from "./readings.ts";
import { DEFAULT_READING_THRESHOLDS, type Reading, type ReadingsReport } from "./types.ts";

type Finding = LedgerEventOf<"offer_made">["validation"]["findings"][number];
type Citations = LedgerEventOf<"offer_made">["draft"]["citations"];
type Review = LedgerEventOf<"reviewed">;

const agent = { kind: "agent" } as const;
const person = { kind: "person", name: "reviewer-one" } as const;
const automated = { kind: "automated", name: "eval-reviewer" } as const;

const POPULATION = "trip_note@1";
const AT = "2026-08-03T09:00:00.000Z";
const BASE = Date.parse("2026-08-01T09:00:00Z");

const contract = defineContract({
  name: "trip_note",
  version: 1,
  source: import.meta.url,
  description: "A synthetic contract for the readings tests.",
  input: z.object({ tripId: z.string() }),
  fields: {
    total: derived(z.number()),
    payer: extracted(z.string()),
    memo: derived(z.string()),
  },
  checks: [
    { id: "sum", severity: "blocker", covers: ["total"], run: () => [] },
    { id: "round", severity: "flag", covers: ["total"], run: () => [] },
  ],
});

let clock = 0;

/** One synthetic run's events in order, each a minute after the last, its seqs tracked. */
class Run {
  readonly runId: string;
  readonly events: LedgerEvent[] = [];

  constructor(runId: string) {
    this.runId = runId;
    this.events.push({
      type: "run_started",
      runId,
      at: this.#next(),
      by: agent,
      contract: { name: "trip_note", version: 1 },
      stillpoint: "0.2.0",
      input: { tripId: "trip-001" },
      population: POPULATION,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
    });
  }

  #next(): string {
    clock += 1;
    return new Date(BASE + clock * 60_000).toISOString();
  }

  #push(event: LedgerEvent): number {
    this.events.push(event);
    return this.events.length;
  }

  lookup(sourceId = "get_trip-1"): number {
    const content = { total: 100, payer: "Payer 1" };
    return this.#push({
      type: "lookup_called",
      runId: this.runId,
      at: this.#next(),
      by: agent,
      lookup: "get_trip",
      args: { tripId: "trip-001" },
      result: { ok: true, sourceId, content, contentHash: hashJson(content) },
    });
  }

  offer(
    values: Record<string, string | number>,
    options: {
      readonly by?: LedgerEvent["by"];
      readonly findings?: readonly Finding[];
      readonly citations?: Citations;
      readonly supplied?: readonly string[];
    } = {},
  ): number {
    const draft = { values, citations: options.citations ?? {} };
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

  submit(offerSeq: number, result: "blocked" | "review" | "settled", reasons: Reason[]): number {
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
      readonly override?: boolean;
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
      ...(options.override ? { override: { reason: "The trip system is behind." } } : {}),
      ...(action === "reject" ? { reason: "Not usable." } : {}),
    });
  }

  settle(offerSeq: number, values: Record<string, string | number>): this {
    const viaSeq = this.events.length;
    this.#push({
      type: "settled",
      runId: this.runId,
      at: this.#next(),
      by: person,
      offerSeq,
      values,
      via: { type: "reviewed", seq: viaSeq },
    });
    return this;
  }
}

const AGENT_VALUES = { total: 100, payer: "Payer 1", memo: "Dinner." };
const ASSIST: Reason[] = [{ kind: "assist" }];

function runId(n: number): string {
  return `run-${String(n).padStart(3, "0")}`;
}

/** Runs `from` to `to`, numbered, each built by `make`. */
function numbered(from: number, to: number, make: (id: string) => Run): Run[] {
  return Array.from({ length: to - from + 1 }, (_, i) => make(runId(from + i)));
}

function approved(id: string, by: Review["by"] = person): Run {
  const run = new Run(id);
  run.lookup();
  const offer = run.offer(AGENT_VALUES);
  run.submit(offer, "review", ASSIST);
  run.review("approve", { by, offerSeq: offer });
  return run.settle(offer, AGENT_VALUES);
}

/**
 * The agent's offer, reviewed and corrected by `by` to `after`, the correction citing
 * `citations`; the run recorded a lookup, and the agent supplied a note.
 */
function corrected(
  id: string,
  after: Record<string, string | number>,
  options: { readonly by?: Review["by"]; readonly citations?: Citations } = {},
): Run {
  const by = options.by ?? person;
  const run = new Run(id);
  run.lookup();
  const offer = run.offer(AGENT_VALUES, { supplied: ["note-1"] });
  run.submit(offer, "review", ASSIST);
  const merged = { ...AGENT_VALUES, ...after };
  const correction = run.offer(merged, { by, citations: options.citations ?? {} });
  run.review("correct", {
    by,
    offerSeq: correction,
    changes: Object.entries(after).map(([field, value]) => ({
      field,
      before: AGENT_VALUES[field as keyof typeof AGENT_VALUES],
      after: value,
    })),
  });
  return run.settle(correction, merged);
}

function finding(checkId: string, severity: Finding["severity"]): Finding {
  return { checkId, checkKind: "contract", severity, path: ["total"], message: `${checkId}.` };
}

/** An offer flagged by `round`, approved with the reviewer's verdict on the flag. */
function flagged(id: string, verdict: "right" | "wrong", by: Review["by"] = person): Run {
  const run = new Run(id);
  const flag = finding("round", "flag");
  const offer = run.offer(AGENT_VALUES, { findings: [flag] });
  run.submit(offer, "review", [{ kind: "flag", finding: flag }]);
  run.review("approve", {
    by,
    offerSeq: offer,
    verdicts: [{ checkId: "round", path: ["total"], verdict }],
  });
  return run.settle(offer, AGENT_VALUES);
}

/**
 * The agent's offer, blocked by `sum` until it ran out of submits; then a person either
 * settled their correction over the standing blocker, fixed it, or rejected the run.
 */
function blocked(id: string, outcome: "override" | "fix" | "reject", by: Review["by"] = person) {
  const run = new Run(id);
  const blocker = finding("sum", "blocker");
  const offer = run.offer(AGENT_VALUES, { findings: [blocker] });
  run.submit(offer, "blocked", [{ kind: "blocker", finding: blocker }]);
  run.submit(offer, "review", [
    { kind: "blocker", finding: blocker },
    { kind: "exhausted", blockedSubmits: 2, limit: 2 },
  ]);
  if (outcome === "reject") {
    run.review("reject", { by, offerSeq: offer });
    return run;
  }
  const values = { ...AGENT_VALUES, memo: "Dinner for two." };
  const correction = run.offer(values, {
    by,
    findings: outcome === "override" ? [blocker] : [],
  });
  run.review("correct", {
    by,
    offerSeq: correction,
    changes: [{ field: "memo", before: "Dinner.", after: "Dinner for two." }],
    override: outcome === "override",
  });
  return run.settle(correction, values);
}

/** A clean run at auto sent to a person as a spot check, and what came of it. */
function spotCheck(
  id: string,
  outcome: "approve" | "correct" | "reject" | "waiting",
  by: Review["by"] = person,
): Run {
  const run = new Run(id);
  const offer = run.offer(AGENT_VALUES);
  run.submit(offer, "review", [{ kind: "spot_check", every: 20 }]);
  if (outcome === "approve") {
    run.review("approve", { by, offerSeq: offer });
    run.settle(offer, AGENT_VALUES);
  } else if (outcome === "correct") {
    const values = { ...AGENT_VALUES, total: 120 };
    const correction = run.offer(values, { by });
    run.review("correct", {
      by,
      offerSeq: correction,
      changes: [{ field: "total", before: 100, after: 120 }],
    });
    run.settle(correction, values);
  } else if (outcome === "reject") {
    run.review("reject", { by, offerSeq: offer });
  }
  return run;
}

async function ledgerOf(runs: readonly Run[]): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  for (const run of runs) for (const event of run.events) await ledger.append(event);
  return ledger;
}

async function readingsFor(
  runs: readonly Run[],
  options: Partial<Parameters<typeof readingsOf>[1]> = {},
): Promise<ReadingsReport> {
  return readingsOf(readOnly(await ledgerOf(runs)), { at: AT, contracts: [contract], ...options });
}

async function found(runs: readonly Run[], kind: Reading["kind"]): Promise<Reading[]> {
  const report = await readingsFor(runs);
  return report.populations.flatMap((p) => p.found).filter((reading) => reading.kind === kind);
}

describe("a field people correct often that no check covers", () => {
  it("fires at three corrections in one review in five, naming the runs", async () => {
    const runs = [
      ...numbered(1, 3, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(4, 15, (id) => approved(id)),
    ];
    expect(await found(runs, "uncovered_field")).toEqual([
      {
        kind: "uncovered_field",
        population: POPULATION,
        field: "memo",
        corrected: { count: 3, of: 15 },
        runIds: ["run-001", "run-002", "run-003"],
      },
    ]);
  });

  it("doesn't fire below the count, below the share, or on a covered field", async () => {
    const twoOfTen = [
      ...numbered(1, 2, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(3, 10, (id) => approved(id)),
    ];
    expect(await found(twoOfTen, "uncovered_field")).toEqual([]);

    const threeOfSixteen = [
      ...numbered(1, 3, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(4, 16, (id) => approved(id)),
    ];
    expect(await found(threeOfSixteen, "uncovered_field")).toEqual([]);

    // total has a contract check and payer is extracted: both covered, however often corrected.
    const covered = numbered(1, 5, (id) => corrected(id, { total: 120, payer: "Payer 2" }));
    expect(await found(covered, "uncovered_field")).toEqual([]);
  });

  it("counts a person's corrections only, never an automated reviewer's", async () => {
    const runs = [
      ...numbered(1, 2, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(3, 6, (id) => corrected(id, { memo: "Dinner for two." }, { by: automated })),
      ...numbered(7, 8, (id) => approved(id)),
    ];
    expect(await found(runs, "uncovered_field")).toEqual([]);
  });

  it("says it can't be worked out without the contract the population ran under", async () => {
    const runs = numbered(1, 3, (id) => corrected(id, { memo: "Dinner for two." }));
    const without = await readingsFor(runs, { contracts: [] });
    expect(without.populations[0]?.unread).toEqual([
      {
        kind: "uncovered_field",
        reason:
          "No contracts were given, so which fields no check covers can't be worked out; give trip_note@1.",
      },
    ]);
    const other = defineContract({ ...contract, version: 2 });
    const mismatched = await readingsFor(runs, { contracts: [other] });
    expect(mismatched.populations[0]?.unread).toEqual([
      {
        kind: "uncovered_field",
        reason:
          "trip_note@1 isn't among the contracts given, so which fields no check covers can't be worked out.",
      },
    ]);
    expect(mismatched.populations[0]?.found.map((r) => r.kind)).not.toContain("uncovered_field");
    const given = await readingsFor(runs);
    expect(given.populations[0]?.unread).toEqual([]);
  });
});

describe("corrections citing facts the lookups lack", () => {
  const fix = { total: 120 };
  const none = (id: string) => corrected(id, fix);
  const suppliedOnly = (id: string) =>
    corrected(id, fix, { citations: { total: [{ source: "note-1" }] } });
  const unrecorded = (id: string) =>
    corrected(id, fix, { citations: { total: [{ source: "get_trip-9", at: "total" }] } });
  const fromLookup = (id: string) =>
    corrected(id, fix, {
      citations: { total: [{ source: "note-1" }, { source: "get_trip-1", at: "total" }] },
    });

  it("fires when most of a field's corrections cite no lookup result, naming those runs", async () => {
    const runs = [
      none(runId(1)),
      fromLookup(runId(2)),
      suppliedOnly(runId(3)),
      unrecorded(runId(4)),
    ];
    expect(await found(runs, "uncited_correction")).toEqual([
      {
        kind: "uncited_correction",
        population: POPULATION,
        field: "total",
        uncited: { count: 3, of: 4 },
        runIds: ["run-001", "run-003", "run-004"],
      },
    ]);
  });

  it("doesn't fire below three uncited runs or below half the field's corrections", async () => {
    expect(
      await found(
        [none(runId(1)), suppliedOnly(runId(2)), fromLookup(runId(3))],
        "uncited_correction",
      ),
    ).toEqual([]);
    const minority = [
      none(runId(1)),
      suppliedOnly(runId(2)),
      unrecorded(runId(3)),
      ...numbered(4, 7, fromLookup),
    ];
    expect(await found(minority, "uncited_correction")).toEqual([]);
  });

  it("reads a lookup cited under the field's path, and skips a value given back unchanged", async () => {
    const nested = (id: string) =>
      corrected(
        id,
        { memo: "Dinner for two." },
        {
          citations: { "memo.text": [{ source: "get_trip-1" }] },
        },
      );
    const unchanged = (id: string) => corrected(id, { total: 100 });
    const runs = [...numbered(1, 3, nested), ...numbered(4, 6, unchanged)];
    expect(await found(runs, "uncited_correction")).toEqual([]);
  });

  it("ignores an automated reviewer's corrections", async () => {
    const runs = numbered(1, 4, (id) => corrected(id, fix, { by: automated }));
    expect(await found(runs, "uncited_correction")).toEqual([]);
  });
});

describe("a flag reviewers mostly mark wrong", () => {
  it("fires at three wrong verdicts making a clear majority, naming the runs", async () => {
    const runs = [
      flagged(runId(1), "wrong"),
      flagged(runId(2), "right"),
      flagged(runId(3), "wrong"),
      flagged(runId(4), "right"),
      flagged(runId(5), "wrong"),
    ];
    expect(await found(runs, "wrong_flag")).toEqual([
      {
        kind: "wrong_flag",
        population: POPULATION,
        checkId: "round",
        wrong: { count: 3, of: 5 },
        runIds: ["run-001", "run-003", "run-005"],
      },
    ]);
  });

  it("doesn't fire on two wrong verdicts, on an even split, or on automated verdicts", async () => {
    expect(
      await found([flagged(runId(1), "wrong"), flagged(runId(2), "wrong")], "wrong_flag"),
    ).toEqual([]);
    const even = [
      ...numbered(1, 3, (id) => flagged(id, "wrong")),
      ...numbered(4, 6, (id) => flagged(id, "right")),
    ];
    expect(await found(even, "wrong_flag")).toEqual([]);
    const bots = [
      ...numbered(1, 2, (id) => flagged(id, "wrong")),
      ...numbered(3, 6, (id) => flagged(id, "wrong", automated)),
    ];
    expect(await found(bots, "wrong_flag")).toEqual([]);
  });
});

describe("a blocker people often override", () => {
  it("fires at three overrides in one run in four that faced it, naming those runs", async () => {
    const runs = [
      ...numbered(1, 3, (id) => blocked(id, "override")),
      ...numbered(4, 11, (id) => blocked(id, "fix")),
      blocked(runId(12), "reject"),
    ];
    expect(await found(runs, "overridden_blocker")).toEqual([
      {
        kind: "overridden_blocker",
        population: POPULATION,
        checkId: "sum",
        overridden: { count: 3, of: 12 },
        runIds: ["run-001", "run-002", "run-003"],
      },
    ]);
  });

  it("doesn't fire on two overrides, below the share, or on an automated reviewer's", async () => {
    const two = [...numbered(1, 2, (id) => blocked(id, "override")), blocked(runId(3), "fix")];
    expect(await found(two, "overridden_blocker")).toEqual([]);
    const rare = [
      ...numbered(1, 3, (id) => blocked(id, "override")),
      ...numbered(4, 13, (id) => blocked(id, "fix")),
    ];
    expect(await found(rare, "overridden_blocker")).toEqual([]);
    const bots = numbered(1, 4, (id) => blocked(id, "override", automated));
    expect(await found(bots, "overridden_blocker")).toEqual([]);
  });
});

describe("rising corrections in spot checks at auto", () => {
  const outcomes = (pattern: string, by: Review["by"] = person, start = 1) =>
    [...pattern].map((c, i) =>
      spotCheck(runId(start + i), c === "c" ? "correct" : c === "r" ? "reject" : "approve", by),
    );

  it("fires when the latest window holds two more corrections than the one before", async () => {
    // A rejection counts as a correction; a spot check waiting for a person isn't judged yet.
    const runs = [...outcomes("caaaa" + "acarc"), spotCheck(runId(11), "waiting")];
    expect(await found(runs, "rising_spot_checks")).toEqual([
      {
        kind: "rising_spot_checks",
        population: POPULATION,
        previous: { count: 1, of: 5 },
        latest: { count: 3, of: 5 },
        runIds: ["run-007", "run-009", "run-010"],
      },
    ]);
  });

  it("compares the latest two windows only, and needs both full", async () => {
    expect(await found(outcomes("acaaa" + "aacac"), "rising_spot_checks")).toEqual([]);
    expect(await found(outcomes("aaaa" + "aaccc"), "rising_spot_checks")).toEqual([]);
    // Older spot checks before the two windows don't count either way.
    expect(await found(outcomes("ccccc" + "aaaaa" + "aaacc"), "rising_spot_checks")).toHaveLength(
      1,
    );
  });

  it("ignores spot checks an automated reviewer judged, and runs that weren't spot checks", async () => {
    const runs = [
      ...outcomes("aaaaa"),
      ...outcomes("ccccc", automated, 6),
      ...numbered(11, 15, (id) => corrected(id, { total: 120 })),
    ];
    expect(await found(runs, "rising_spot_checks")).toEqual([]);
  });

  it("takes thresholds given in place of the defaults", async () => {
    const report = await readingsFor(outcomes("aa" + "cc"), {
      thresholds: { risingSpotChecks: { window: 2, minRise: 2 } },
    });
    expect(report.populations[0]?.found.map((r) => r.kind)).toEqual(["rising_spot_checks"]);
    expect(DEFAULT_READING_THRESHOLDS.risingSpotChecks).toEqual({ window: 5, minRise: 2 });
  });
});

describe("readings only read", () => {
  const READS = [
    "cases",
    "decisions",
    "events",
    "qualifications",
    "replayRecords",
    "rungOf",
    "runs",
  ];

  function busyRuns(): Run[] {
    return [
      ...numbered(1, 3, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(4, 6, (id) => flagged(id, "wrong")),
    ];
  }

  it("runs on a view whose methods are only the read ones", async () => {
    const view = readOnly(await ledgerOf(busyRuns()));
    expect(Object.keys(view).sort()).toEqual(READS);
    for (const write of ["append", "appendAll", "decide", "qualify"]) {
      expect(write in view, write).toBe(false);
    }
    expect(Object.isFrozen(view)).toBe(true);
    const report = await readingsOf(view, { at: AT, contracts: [contract] });
    expect(report.populations[0]?.found.map((r) => r.kind)).toEqual([
      "uncovered_field",
      "uncited_correction",
      "wrong_flag",
    ]);
  });

  it("never reaches a ledger's append or decide, from readings or from stats", async () => {
    const ledger = await ledgerOf(busyRuns());
    const touched = new Set<string>();
    const watched = new Proxy(ledger, {
      get(target, key, receiver) {
        if (typeof key === "string") touched.add(key);
        const value: unknown = Reflect.get(target, key, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Ledger;
    await readingsOf(readOnly(watched), { at: AT, contracts: [contract] });
    await statsOf(watched, { at: AT, contracts: [contract] });
    expect(touched.has("append")).toBe(false);
    expect(touched.has("decide")).toBe(false);
  });

  it("gives plain data: no functions, no classes, the same after a JSON round trip", async () => {
    const report = await readingsOf(readOnly(await ledgerOf(busyRuns())), {
      at: AT,
      contracts: [],
    });
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    const plain = (value: unknown): boolean => {
      if (value === null || ["string", "number", "boolean"].includes(typeof value)) return true;
      if (Array.isArray(value)) return value.every(plain);
      if (typeof value !== "object") return false;
      return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(plain);
    };
    expect(plain(report)).toBe(true);
    expect(report.populations[0]?.found.length).toBeGreaterThan(0);
  });

  it("works from a ledger that has only the read methods", async () => {
    const ledger = await ledgerOf(busyRuns());
    const reads: ReadonlyLedger = {
      events: (id) => ledger.events(id),
      runs: (filter) => ledger.runs(filter),
      cases: (filter) => ledger.cases(filter),
      decisions: (filter) => ledger.decisions(filter),
      rungOf: (population) => ledger.rungOf(population),
      qualifications: (filter) => ledger.qualifications(filter),
      replayRecords: (filter) => ledger.replayRecords(filter),
    };
    const report = await readingsOf(reads, { at: AT, contracts: [contract] });
    expect(report.populations).toHaveLength(1);
  });
});

describe("readingsOf", () => {
  it("reads one population when asked, and refuses an instant that isn't one", async () => {
    const other = new Run("run-900");
    other.events[0] = { ...other.events[0], population: "trip_note@1 label=trial" } as LedgerEvent;
    const report = await readingsFor([approved(runId(1)), other], {
      population: "trip_note@1 label=trial",
    });
    expect(report).toEqual({
      at: AT,
      populations: [{ population: "trip_note@1 label=trial", found: [], unread: [] }],
    });
    await expect(readingsOf(new MemoryLedger(), { at: "yesterday" })).rejects.toThrow("yesterday");
  });
});

describe("readings in the stats report", () => {
  it("puts each population's readings in its stats and its block, each with its runs", async () => {
    const runs = [
      ...numbered(1, 3, (id) => corrected(id, { memo: "Dinner for two." })),
      ...numbered(4, 6, (id) => flagged(id, "wrong")),
      ...numbered(7, 9, (id) => blocked(id, "override")),
    ];
    const ledger = await ledgerOf(runs);
    const stats = await statsOf(ledger, { at: AT, contracts: [contract] });
    const [population] = stats.populations;
    expect(population?.readings).toEqual(
      (await readingsOf(readOnly(ledger), { at: AT, contracts: [contract] })).populations.map(
        ({ found, unread }) => ({ found, unread }),
      )[0],
    );
    const lines = formatStats(stats);
    const start = lines.indexOf(
      "  Readings, suggestions only: none changes the contract by itself",
    );
    expect(lines.slice(start + 1)).toEqual([
      "    field memo: a person corrected it in 6 of 9 (67%) reviews, and no check covers it",
      "      runs run-001, run-002, run-003, run-007, run-008, run-009",
      "    field memo: a person's correction cited no lookup result in 6 of 6 (100%) runs, so the lookups may lack the fact",
      "      runs run-001, run-002, run-003, run-007, run-008, run-009",
      "    flag round: a person marked it wrong in 3 of 3 (100%) verdicts",
      "      runs run-004, run-005, run-006",
      "    blocker sum: a person settled over it in 3 of 3 (100%) runs that faced it",
      "      runs run-007, run-008, run-009",
    ]);
  });

  it("shows a rise in spot checks and a reading not worked out", async () => {
    const runs = [..."aaaaa", ..."ccaaa"].map((c, i) =>
      spotCheck(runId(i + 1), c === "c" ? "correct" : "approve"),
    );
    const lines = formatStats(await statsOf(await ledgerOf(runs), { at: AT }));
    expect(lines.slice(-3)).toEqual([
      "    spot checks at auto: corrections rose from 0 of 5 (0%) to 2 of 5 (40%)",
      "      runs run-006, run-007",
      "    not worked out: fields corrected with no check covering them. No contracts were given, so which fields no check covers can't be worked out; give trip_note@1.",
    ]);
  });
});

describe("readings and replay runs", () => {
  it("lists no replay population: a replay is never reviewed, so it suggests nothing", async () => {
    const replay = new Run("replay-run-001-5");
    const [start] = replay.events;
    if (start?.type !== "run_started") throw new Error("A run starts with run_started");
    replay.events[0] = {
      ...start,
      population: `${POPULATION} replay`,
      replayOf: { runId: "run-001", reviewSeq: 5, version: 1 },
    };
    replay.submit(replay.offer(AGENT_VALUES), "review", ASSIST);

    const report = await readingsFor([approved("run-001"), replay]);
    expect(report.populations.map((p) => p.population)).toEqual([POPULATION]);
    const asked = await readingsFor([approved("run-001"), replay], {
      population: `${POPULATION} replay`,
    });
    expect(asked.populations).toEqual([]);
  });
});
