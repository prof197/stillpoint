import {
  buildCase,
  createLoop,
  defineContract,
  explainReason,
  type LabeledCase,
  MemoryLedger,
  populationKey,
  qualify,
  run,
  scriptedFulfiller,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "./contract.ts";
import { splitter } from "./fulfiller.ts";

const CI = { kind: "automated", name: "ci" } as const;

// The transfers have many right answers: any set that settles everyone in few enough payments.

/**
 * The generated evals in miniature: an agent fills each trip and a reviewer approves it. The
 * agent lists the same transfers as plain code would, the other way round, so a replay holds
 * the transfers to the checks rather than to the agent's order. On trip-004 the reviewer
 * overrides the receipts instead: the two friends called it even.
 */
async function generatedEvals(ledger: MemoryLedger) {
  let tick = 0;
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => new Date(Date.UTC(2026, 5, 1, 9, tick++)).toISOString(),
    newRunId: () => `run-${String(tick).padStart(3, "0")}`,
  });
  const agent = scriptedFulfiller<{ tripId: string }>({
    name: "toy_agent",
    steps: [
      async (context) => {
        const offer = await splitter.fulfill({ ...context, config: splitter.config });
        const transfers = offer.values.transfers as { from: string; to: string; cents: number }[];
        return { ...offer, values: { ...offer.values, transfers: [...transfers].reverse() } };
      },
    ],
  });
  const settled: LabeledCase[] = [];
  let forgiven: LabeledCase | undefined;
  for (const tripId of ["trip-001", "trip-002", "trip-003", "trip-004"]) {
    const filled = await run(contract, { tripId }, agent, { api });
    const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
    if (tripId === "trip-004") {
      const cite = [{ source: "get_expenses-1" }];
      await api.correct(filled.runId, {
        by: "reviewer-one",
        values: { balances: { alpha: 0, bravo: 0 }, transfers: [] },
        citations: { balances: cite, transfers: cite },
        override: { reason: "The two friends called it even." },
      });
    } else {
      await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
    }
    const [labeled] = (await ledger.cases()).filter((c) => c.runId === filled.runId);
    if (labeled === undefined) throw new Error(`No case for ${tripId}`);
    if (tripId === "trip-004") forgiven = labeled;
    else settled.push(labeled);
  }
  if (forgiven === undefined) throw new Error("No forgiven case");
  return { settled, forgiven };
}

describe("plain_splitter as a swap for the agent", () => {
  it("is refused until a replay reproduces every case, then starts at assist", async () => {
    const ledger = new MemoryLedger();
    const { settled, forgiven } = await generatedEvals(ledger);
    const api = createLoop({
      ledger,
      contracts: [contract],
      now: () => "2026-06-02T09:00:00Z",
      newRunId: () => "run-swap",
    });
    const fill = () => run(contract, { tripId: "trip-005" }, splitter, { api, swap: true });
    const population = populationKey({
      contract: { name: contract.name, version: contract.version },
      fulfiller: splitter.identity,
    });

    // Before any replay.
    await expect(fill()).rejects.toMatchObject({ code: "unqualified" });

    // Plain code can't know the friends called it even, so this replay misses that case.
    const missed = await qualify(contract, [...settled, forgiven], splitter, {
      ledger,
      at: "2026-06-02T08:00:00Z",
      by: CI,
    });
    expect(missed.population).toBe(population);
    expect(missed.reproduced).toBe(3);
    expect(missed.misses).toEqual([
      { runId: forgiven.runId, reviewSeq: forgiven.reviewSeq, fields: ["balances"] },
    ]);
    await expect(fill()).rejects.toMatchObject({ code: "unqualified" });

    // The cases settled by the receipts, which plain code reproduces in full.
    const full = await qualify(contract, settled, splitter, {
      ledger,
      at: "2026-06-02T08:30:00Z",
      by: CI,
    });
    expect(full.misses).toEqual([]);
    const filled = await fill();
    expect(filled.submit.result).toBe("review");
    expect(filled.submit.reasons).toEqual([explainReason({ kind: "assist" })]);

    const shown = await buildCase(ledger, population, {
      contracts: [contract],
      at: "2026-06-02T09:00:00Z",
    });
    expect(shown.rung).toBe("assist");
    expect(shown.qualification).toEqual({
      at: "2026-06-02T08:30:00Z",
      by: "ci",
      cases: 3,
      reproduced: 3,
      qualifies: true,
      misses: [],
    });
  });

  it("misses every case whose transfers are held to the agent's order", async () => {
    const { settled } = await generatedEvals(new MemoryLedger());
    // The contract as it would be had it declared no free field.
    const held = defineContract({ ...contract, free: [] });
    const exact = await qualify(held, settled, splitter, {
      ledger: new MemoryLedger(),
      at: "2026-06-02T08:00:00Z",
      by: CI,
    });
    // trip-003 has a single transfer, which reads the same either way.
    expect(exact.misses.map((miss) => miss.fields)).toEqual([["transfers"], ["transfers"]]);
  });
});
