import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, hashJson, STILLPOINT_VERSION } from "../contract/index.ts";
import { type LedgerEvent, MemoryLedger, type Reason } from "../ledger/index.ts";
import { createLoop } from "./loop.ts";

// Replay runs sit in the ledger beside live ones, in a population of their own. The loop must
// never take one for live work: not in the review list, and not in the count of clean runs
// that picks a population's next spot check.

const contract = defineContract({
  name: "toy_note",
  version: 1,
  source: import.meta.url,
  description: "A short note.",
  input: z.object({ topic: z.string() }),
  fields: { note: derived(z.string()) },
  checks: [
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 20 ? [] : [{ path: "note", message: "Too long" }]),
    },
  ],
});

const LIVE = "toy_note@1";
const REPLAY = `${LIVE} replay`;

function setup(ledger: MemoryLedger, spotCheckEvery?: number) {
  let runs = 0;
  return createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    ...(spotCheckEvery === undefined ? {} : { spotCheckEvery: { toy_note: spotCheckEvery } }),
  });
}

/**
 * A replay run as replay records one: started in the replay population, marked with its case,
 * and submitted with the reasons given, which for these tests are those a live run would be
 * counted or listed by.
 */
function replayRun(runId: string, reasons: Reason[]): LedgerEvent[] {
  const at = "2026-03-01T08:00:00Z";
  const by = { kind: "agent" } as const;
  const draft = { values: { note: "Short." }, citations: {} };
  return [
    {
      type: "run_started",
      runId,
      at,
      by,
      contract: { name: "toy_note", version: 1 },
      stillpoint: STILLPOINT_VERSION,
      input: { topic: "tea" },
      population: REPLAY,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
      replayOf: { runId: "run-000", reviewSeq: 4, version: 1 },
    },
    {
      type: "offer_made",
      runId,
      at,
      by,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    },
    { type: "submitted", runId, at, by, mode: "complete", offerSeq: 2, result: "review", reasons },
  ];
}

async function promote(ledger: MemoryLedger): Promise<void> {
  const content = { runs: 30 };
  await ledger.decide({
    type: "decided",
    population: LIVE,
    at: "2026-03-01T08:00:00Z",
    by: { kind: "person", name: "reviewer-one" },
    action: "promote",
    from: "assist",
    to: "auto",
    reason: "The synthetic case says so.",
    case: { hash: hashJson(content), content },
  });
}

async function cleanRun(loop: ReturnType<typeof setup>) {
  const { runId } = await loop.startRun("toy_note", { topic: "tea" });
  await loop.offer(runId, {
    values: { note: "Short." },
    citations: { note: [{ source: "brief" }] },
    supplied: [{ id: "brief", text: "Short." }],
  });
  return loop.submit(runId, "complete");
}

describe("the loop and replay runs", () => {
  it("leaves replay runs out of the review list, under any filter", async () => {
    const ledger = new MemoryLedger();
    const loop = setup(ledger);
    await cleanRun(loop);
    await ledger.appendAll(replayRun("replay-run-000-4", [{ kind: "assist" }]));

    expect((await loop.waiting()).map((view) => view.runId)).toEqual(["run-001"]);
    expect(await loop.waiting({ population: REPLAY })).toEqual([]);
    // Open, the replay run would read as waiting; it's the population that keeps it out.
    expect((await loop.getRun("replay-run-000-4")).status).toBe("review");
  });

  it("counts a population's spot checks over its live runs alone", async () => {
    const ledger = new MemoryLedger();
    await promote(ledger);
    const loop = setup(ledger, 3);
    expect(await cleanRun(loop)).toMatchObject({ result: "settled" });
    // Two replay submits that a count by contract would take for the 2nd and 3rd clean runs.
    await ledger.appendAll(replayRun("replay-a", [{ kind: "spot_check", every: 3 }]));
    await ledger.appendAll(replayRun("replay-b", [{ kind: "spot_check", every: 3 }]));

    expect(await cleanRun(loop)).toMatchObject({ result: "settled" });
    expect(await cleanRun(loop)).toMatchObject({
      result: "review",
      reasons: [{ kind: "spot_check" }],
    });
  });
});
