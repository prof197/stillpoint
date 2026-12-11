import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, STILLPOINT_VERSION } from "../../contract/index.ts";
import {
  type LedgerEvent,
  type LedgerEventOf,
  MemoryLedger,
  populationKey,
  type Reason,
  type Reviewer,
} from "../../ledger/index.ts";
import { lowerBound } from "./bound.ts";
import { buildCase, formatCase } from "./build.ts";
import { caseHash } from "./hash.ts";

// A fulfiller's replays of captured cases sit in the ledger beside its live runs, in a replay
// population of their own. The case's live rows never count them.

const v2 = defineContract({
  name: "toy_note",
  version: 2,
  source: import.meta.url,
  description: "A short note and its tone.",
  input: z.object({ topic: z.string() }),
  fields: { note: derived(z.string()), tone: derived(z.enum(["plain", "warm"])) },
  checks: [
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Too long" }]),
    },
  ],
});

const FULFILLER = { name: "plain_note", version: 1, configHash: "cfg-1" };
const LIVE = populationKey({ contract: { name: "toy_note", version: 2 }, fulfiller: FULFILLER });
const REPLAY = `${LIVE} replay`;
const READ_AT = "2026-03-10T09:00:00.000Z";
const agent = { kind: "agent" } as const;
const reviewer: Reviewer = { kind: "person", name: "reviewer-one" };

const day = (n: number, hour = 9) => new Date(Date.UTC(2026, 2, n, hour)).toISOString();

/** A live run of the population, approved as it stood by a person. */
async function liveRun(ledger: MemoryLedger, runId: string, n: number): Promise<void> {
  const values = { note: "Short.", tone: "plain" };
  const draft = { values, citations: { note: [{ source: "brief" }], tone: [{ source: "brief" }] } };
  await ledger.appendAll([
    {
      type: "run_started",
      runId,
      at: day(n),
      by: agent,
      contract: { name: "toy_note", version: 2 },
      stillpoint: STILLPOINT_VERSION,
      input: { topic: "tea" },
      fulfiller: FULFILLER,
      population: LIVE,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
    },
    {
      type: "offer_made",
      runId,
      at: day(n),
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    },
    {
      type: "submitted",
      runId,
      at: day(n),
      by: agent,
      mode: "complete",
      offerSeq: 2,
      result: "review",
      reasons: [{ kind: "assist" }],
    },
    {
      type: "reviewed",
      runId,
      at: day(n, 10),
      by: reviewer,
      action: "approve",
      offerSeq: 2,
      verdicts: [],
      changes: [],
    },
    {
      type: "settled",
      runId,
      at: day(n, 10),
      by: reviewer,
      offerSeq: 2,
      values,
      via: { type: "reviewed", seq: 4 },
    },
  ]);
}

type Scores = LedgerEventOf<"replay_scored">["fields"];

interface ReplaySpec {
  readonly runId: string;
  /** The case replayed: its run, its review and the version it ran under. */
  readonly of: { readonly runId: string; readonly reviewSeq: number; readonly version: number };
  /** The day the case's run started, which the replay starts at. */
  readonly startedDay: number;
  /** The reasons the replay's submit went where it went; a clean one's are the rung's alone. */
  readonly reasons?: readonly Reason[];
  /** The automated score; none when the replay never offered. */
  readonly scores?: Scores;
  /** A person's score of the new fields, when one judged them. */
  readonly judged?: Scores;
  /** When the replay pass scored it. */
  readonly scoredAt?: string;
}

/** A replay run as replay records one, with its scores. */
async function replayRun(ledger: MemoryLedger, spec: ReplaySpec): Promise<void> {
  const { runId } = spec;
  const at = day(spec.startedDay);
  const scoredAt = spec.scoredAt ?? day(9);
  const values = { note: "Short.", tone: "warm" };
  const draft = { values, citations: { note: [{ source: "brief" }], tone: [{ source: "brief" }] } };
  const events: LedgerEvent[] = [
    {
      type: "run_started",
      runId,
      at,
      by: agent,
      contract: { name: "toy_note", version: 2 },
      stillpoint: STILLPOINT_VERSION,
      input: { topic: "tea" },
      fulfiller: FULFILLER,
      population: REPLAY,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
      replayOf: { ...spec.of },
    },
  ];
  if (spec.scores !== undefined) {
    events.push(
      {
        type: "offer_made",
        runId,
        at,
        by: agent,
        sent: draft,
        supplied: [],
        draft,
        validation: { outcome: "valid", findings: [], missing: [] },
      },
      {
        type: "submitted",
        runId,
        at,
        by: agent,
        mode: "complete",
        offerSeq: 2,
        result: "review",
        reasons: [...(spec.reasons ?? [{ kind: "assist" }])],
      },
      {
        type: "replay_scored",
        runId,
        at: scoredAt,
        by: { kind: "automated", name: "replay" },
        offerSeq: 2,
        fields: [...spec.scores],
      },
    );
  }
  if (spec.judged !== undefined) {
    events.push({
      type: "replay_scored",
      runId,
      at: scoredAt,
      by: reviewer,
      offerSeq: 2,
      fields: [...spec.judged],
    });
  }
  await ledger.appendAll(events);
}

const MATCHED: Scores = [
  { field: "note", outcome: "matched" },
  { field: "tone", outcome: "matched" },
];

describe("buildCase and replay runs", () => {
  it("counts no replay run in the live rows", async () => {
    const ledger = new MemoryLedger();
    await liveRun(ledger, "run-001", 1);
    await liveRun(ledger, "run-002", 2);
    const before = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });

    await replayRun(ledger, {
      runId: "replay-run-001-4",
      of: { runId: "run-001", reviewSeq: 4, version: 2 },
      startedDay: 1,
      scores: MATCHED,
    });
    const after = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });
    expect(after).toEqual(before);
    expect(caseHash(after)).toBe(caseHash(before));
    expect(after.agreement).toMatchObject([{ reviewer: "person", clean: 2, agreed: 2 }]);
  });

  it("refuses a replay population, naming the live one whose case shows it", async () => {
    await expect(
      buildCase(new MemoryLedger(), REPLAY, { contracts: [v2], at: READ_AT }),
    ).rejects.toThrow(`its replays show in the case for ${LIVE}`);
  });
});

/** One pass of replay, recorded as replay records it, of the runs and cases given. */
async function recordPass(
  ledger: MemoryLedger,
  at: string,
  runs: readonly ReplaySpec[],
  notReplayable: LedgerEventOfRecord["notReplayable"] = [],
): Promise<void> {
  await ledger.recordReplay({
    type: "replayed",
    population: REPLAY,
    at,
    by: { kind: "automated", name: "ci" },
    contract: { name: "toy_note", version: 2 },
    fulfiller: FULFILLER,
    runs: runs.map(({ runId, of }) => ({ runId, of: { ...of } })),
    notReplayable: [...notReplayable],
  });
}

type LedgerEventOfRecord = Parameters<MemoryLedger["recordReplay"]>[0];

const flagged: Reason[] = [
  {
    kind: "flag",
    finding: {
      checkId: "note_is_short",
      checkKind: "contract",
      severity: "flag",
      path: ["note"],
      message: "Too long",
    },
  },
  { kind: "assist" },
];

/**
 * A pass over five captured cases of versions 1 and 2, and one it couldn't replay: a replay that
 * matched, one that differed at its note, one a flag kept from being clean, one with a tone no
 * case had a value for, and one that never offered.
 */
const PASS: readonly ReplaySpec[] = [
  {
    runId: "r-1",
    of: { runId: "run-a", reviewSeq: 4, version: 1 },
    startedDay: 1,
    scores: MATCHED,
  },
  {
    runId: "r-2",
    of: { runId: "run-b", reviewSeq: 4, version: 1 },
    startedDay: 2,
    scores: [
      { field: "note", outcome: "differed", accepted: "Brief." },
      { field: "tone", outcome: "matched" },
    ],
  },
  {
    runId: "r-3",
    of: { runId: "run-c", reviewSeq: 5, version: 2 },
    startedDay: 3,
    reasons: flagged,
    scores: MATCHED,
  },
  {
    runId: "r-4",
    of: { runId: "run-d", reviewSeq: 5, version: 2 },
    startedDay: 4,
    scores: [
      { field: "note", outcome: "matched" },
      { field: "tone", outcome: "new" },
    ],
  },
  { runId: "r-5", of: { runId: "run-e", reviewSeq: 5, version: 2 }, startedDay: 5 },
];
const NOT_REPLAYABLE = [
  {
    runId: "run-f",
    reviewSeq: 4,
    version: 1,
    reason: "Its input doesn't parse under version 2: topic is required",
  },
];

async function replayedLedger(): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  await liveRun(ledger, "run-001", 1);
  // An earlier pass, over one case, which the later one replaces in the case.
  await replayRun(ledger, { ...(PASS[0] as ReplaySpec), runId: "r-0", scoredAt: day(8) });
  await recordPass(ledger, day(8), [{ ...(PASS[0] as ReplaySpec), runId: "r-0" }]);
  for (const spec of PASS) await replayRun(ledger, spec);
  await recordPass(ledger, day(9), PASS, NOT_REPLAYABLE);
  return ledger;
}

describe("the case's replay row", () => {
  it("reads the latest pass: what it replayed, from when, and how it agreed", async () => {
    const ledger = await replayedLedger();
    const shown = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });
    expect(shown.replay).toEqual({
      population: REPLAY,
      reviewer: { kind: "automated", name: "replay" },
      at: day(9),
      by: "ci",
      replayed: 5,
      notReplayable: NOT_REPLAYABLE,
      versions: [1, 2],
      captured: { first: day(1), last: day(5) },
      // r-3 drew a flag and r-5 never offered; r-4 waits for a person.
      clean: 3,
      waiting: 1,
      agreed: 1,
      lowerBound: lowerBound(1, 2),
      disagreed: [{ runId: "r-2", of: { runId: "run-b", reviewSeq: 4 }, fields: ["note"] }],
    });
    // Never pooled: people's row is the live runs' alone.
    expect(shown.agreement).toMatchObject([{ reviewer: "person", clean: 1, agreed: 1 }]);
  });

  it("counts a new field once a person judges it, from the instant they do", async () => {
    const ledger = await replayedLedger();
    const judged = (outcome: "right" | "wrong"): LedgerEvent => ({
      type: "replay_scored",
      runId: "r-4",
      at: day(11),
      by: reviewer,
      offerSeq: 2,
      fields: [{ field: "tone", outcome }],
    });
    await ledger.append(judged("right"));

    const before = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });
    expect(before.replay).toMatchObject({ waiting: 1, agreed: 1 });
    const after = await buildCase(ledger, LIVE, { contracts: [v2], at: day(12) });
    expect(after.replay).toMatchObject({ waiting: 0, agreed: 2, lowerBound: lowerBound(2, 3) });

    // A later judgment stands in place of the earlier one.
    await ledger.append({ ...judged("wrong"), at: day(13) });
    const overruled = await buildCase(ledger, LIVE, { contracts: [v2], at: day(14) });
    expect(overruled.replay).toMatchObject({ waiting: 0, agreed: 1 });
    expect(overruled.replay?.disagreed).toContainEqual({
      runId: "r-4",
      of: { runId: "run-d", reviewSeq: 5 },
      fields: ["tone"],
      judgedWrong: { by: reviewer.name, fields: ["tone"] },
    });
    // A person's call reads apart from a field that differed from the accepted value.
    expect(formatCase(overruled)).toContain(
      `  r-4 (case run-d review 5): judged wrong by ${reviewer.name} at tone`,
    );
  });

  it("is absent until a pass is recorded, and the hash covers it", async () => {
    const ledger = new MemoryLedger();
    await liveRun(ledger, "run-001", 1);
    const unreplayed = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });
    expect(unreplayed).not.toHaveProperty("replay");

    for (const spec of PASS) await replayRun(ledger, spec);
    await recordPass(ledger, day(9), PASS, NOT_REPLAYABLE);
    const replayed = await buildCase(ledger, LIVE, { contracts: [v2], at: READ_AT });
    expect(caseHash(replayed)).not.toBe(caseHash(unreplayed));
    const { replay: _, ...rest } = replayed;
    expect(rest).toEqual(unreplayed);
    // Read before the pass ran, the case is as it was.
    const earlier = await buildCase(ledger, LIVE, { contracts: [v2], at: day(8) });
    expect(earlier).not.toHaveProperty("replay");
  });

  it("is printed under the lead, as its own row", async () => {
    const shown = await buildCase(await replayedLedger(), LIVE, { contracts: [v2], at: READ_AT });
    const lines = formatCase(shown);
    const start = lines.findIndex((line) => line.startsWith("Replayed: "));
    expect(lines.slice(start, start + 6)).toEqual([
      `Replayed: 5 of 6 captured cases (${day(9)}, by ci), scored by the automated reviewer "replay", never pooled`,
      `  cases from versions 1, 2, captured ${day(1)} to ${day(5)}`,
      `  agreement, replay (automated): 1 of 2 clean replays matched; at least ${(100 * (lowerBound(1, 2) ?? 0)).toFixed(1)}% at 95% confidence`,
      "  waiting for a person: 1 clean replay with fields no case had a value for",
      "  r-2 (case run-b review 4): differs at note",
      "  not replayable: run-f review 4 (version 1): Its input doesn't parse under version 2: topic is required",
    ]);
  });
});
