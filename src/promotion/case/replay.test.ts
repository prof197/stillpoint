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
import { buildCase } from "./build.ts";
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
