import { join } from "node:path";
import { createLoop, MemoryLedger, readRunFiles } from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "../../examples/expense-split/contract.ts";
import { replayCommand } from "./command.ts";
import { describeDrift, offerDrift } from "./drift.ts";
import { replay } from "./replay.ts";
import { tempEvalRuns } from "./test-runs.ts";
import { withoutMinimalTransfers, withTransferCountNote } from "./variants.ts";

const evalRuns = tempEvalRuns();

describe("offer drift", () => {
  it("lists offers an info check now notes, though no case moves", async () => {
    const runs = await evalRuns();
    const report = replay({ ...runs, contracts: [withTransferCountNote] });
    expect(report.moved).toEqual([]);
    expect(report.drift.flatMap(describeDrift)).toEqual(
      ["run-001 offer 3", "run-002 offer 3", "run-003 offer 3"].flatMap((offer) => [
        `expense_split ${offer}: valid → valid`,
        "  + info transfer_count_note at transfers: 3 transfers.",
      ]),
    );
  });

  it("is printed with the moved cases, and fails nothing on its own", async () => {
    const runs = await evalRuns();
    await replayCommand({ ...runs, contracts: [contract] }, ["--write"]);
    const quiet = await replayCommand({ ...runs, contracts: [withTransferCountNote] }, []);
    expect(quiet.exitCode).toBe(0);
    expect(quiet.output).toContain("3 offers judged differently now");

    const moved = await replayCommand({ ...runs, contracts: [withoutMinimalTransfers] }, []);
    expect(moved.exitCode).toBe(1);
    expect(moved.output.split("\n")).toEqual(
      expect.arrayContaining([
        "  expense_split run-003 offer 3: valid → valid",
        "    - flag minimal_transfers at transfers: 3 transfers, more than people minus one (2).",
      ]),
    );
  });

  it("judges each offer with only the sources recorded up to it", async () => {
    const ledger = new MemoryLedger();
    const api = createLoop({
      ledger,
      contracts: [contract],
      now: () => "2026-06-01T09:00:00Z",
      newRunId: () => "run-101",
    });
    const { runId } = await api.startRun(contract.name, { tripId: "trip-001" });
    const { sourceId } = await api.lookup(runId, "get_expenses", { tripId: "trip-001" });
    const balances = { alpha: 31500, bravo: -12000, charlie: -19500 };
    const transfers = [
      { from: "bravo", to: "alpha", cents: 12000 },
      { from: "charlie", to: "alpha", cents: 19500 },
    ];
    // Cites text that is only supplied with the next offer, so the built-in check blocks it.
    const early = await api.offer(runId, {
      values: { balances, transfers },
      citations: { balances: [{ source: sourceId }], transfers: [{ source: "note-1" }] },
    });
    expect(early.findings.map((finding) => finding.checkId)).toEqual(["cites_recorded_source"]);
    const late = await api.offer(runId, {
      values: {},
      supplied: [{ id: "note-1", text: "Settled in two payments." }],
    });
    expect(late.findings).toEqual([]);
    // A failed lookup is recorded but never a source.
    await api.lookup(runId, "get_expenses", { tripId: "trip-404" }).catch(() => undefined);

    expect(offerDrift(contract, await ledger.events(runId))).toEqual([]);
  });

  it("reports an offer it can't judge again", async () => {
    const runs = await evalRuns();
    const events = readRunFiles(join(runs.ledgersDir, "expense_split"))[0];
    if (events?.[0]?.type !== "run_started") throw new Error("no run");
    const broken = [{ ...events[0], input: { tripId: "" } }, ...events.slice(1)];
    expect(offerDrift(contract, broken).flatMap(describeDrift)).toEqual([
      expect.stringMatching(/^expense_split run-001 offer 3: can't be judged again: /),
    ]);
  });
});
