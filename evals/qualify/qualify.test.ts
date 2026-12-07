import { buildCase, createLoop, explainReason, populationKey, qualifies, run } from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "../../examples/expense-split/contract.ts";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { qualificationReport, qualifyExpenseSplit } from "./qualify.ts";

// The expense split compiles down to plain code: plain_splitter must reproduce every generated
// eval, and the committed report says so. CI fails when either drifts.
describe("plain_splitter on the expense split's generated evals", async () => {
  const result = await qualifyExpenseSplit();
  const { qualification } = result;

  it("reproduces every case", () => {
    expect(qualification.cases.count).toBe(result.settled);
    expect(qualification.cases.count).toBeGreaterThan(0);
    expect(qualification.misses).toEqual([]);
    expect(qualifies(qualification)).toBe(true);
  });

  it("then fills the contract as a swap, starting at assist, with its replay in its case", async () => {
    const { ledger } = result;
    const api = createLoop({
      ledger,
      contracts: [contract],
      now: () => qualification.at,
      newRunId: () => "run-plain-splitter-swap",
    });
    const filled = await run(contract, { tripId: "trip-001" }, splitter, { api, swap: true });
    expect(filled.submit.result).toBe("review");
    expect(filled.submit.reasons).toEqual([explainReason({ kind: "assist" })]);

    const population = populationKey({ contract: result.contract, fulfiller: splitter.identity });
    const shown = await buildCase(ledger, population, {
      contracts: [contract],
      at: qualification.at,
    });
    expect(shown.rung).toBe("assist");
    expect(shown.qualification).toMatchObject({
      cases: qualification.cases.count,
      reproduced: qualification.cases.count,
      qualifies: true,
      misses: [],
    });
  });

  it("matches the committed report", async () => {
    await expect(qualificationReport(result)).toMatchFileSnapshot("./report.md");
  });
});
