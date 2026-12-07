import { describe, expect, it } from "vitest";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { part, partOffer, TOY_CHAIN, total, totalOffer } from "../loop/toy-chain.ts";
import { defineFulfiller, type FulfillContext } from "./fulfiller.ts";
import { resume } from "./resume.ts";
import { RunAttemptError, run } from "./run.ts";

type TotalInput = { parts: { amount: number }[] };

const seen: FulfillContext<TotalInput>[] = [];

/** Sums the parts its input holds, citing each upstream run; off by one when told to be. */
function summer(version: number, off = 0) {
  return defineFulfiller<TotalInput>({
    name: "toy_summer",
    version,
    source: import.meta.url,
    config: { off },
    fulfill: (context) => {
      seen.push(context);
      const sum = context.input.parts.reduce((s, p) => s + p.amount, 0);
      // Once blocked, it fixes its sum: each retry answers the findings it was sent.
      const fix = context.previous === undefined ? off : 0;
      return totalOffer(sum + fix, context.input.parts.length);
    },
  });
}

async function refilled(fulfiller = summer(1)) {
  seen.length = 0;
  let runs = 0;
  let ticks = 0;
  const ledger = new MemoryLedger();
  const loop = createLoop({
    ledger,
    contracts: [...TOY_CHAIN],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  const parts: string[] = [];
  for (const [partId, amount] of [
    ["part-001", 300],
    ["part-002", 400],
  ] as const) {
    const { runId } = await loop.startRun("toy_part", { partId });
    await loop.lookup(runId, "get_part", { partId });
    await loop.offer(runId, partOffer(amount));
    await loop.submit(runId, "complete");
    parts.push(runId);
  }
  const { runId } = await loop.startRun(
    "toy_total",
    {},
    { upstream: { parts }, fulfiller: fulfiller.identity },
  );
  await loop.offer(runId, totalOffer(700, 2));
  await loop.submit(runId, "complete");
  await loop.correct(parts[1] ?? "", { by: "reviewer-one", values: { amount: 450 } });
  return { loop, ledger, runId, parts };
}

describe("resume", () => {
  it("sends a refilled run back to its fulfiller with the input as it stands", async () => {
    const { loop, runId, parts } = await refilled();
    const outcome = await resume(total, runId, summer(1), { api: loop });
    expect(outcome.submit.result).toBe("review");
    expect(outcome.attempts).toHaveLength(1);
    expect(seen[0]?.input).toEqual({ parts: [{ amount: 300 }, { amount: 450 }] });
    expect(seen[0]?.run.upstream).toEqual([
      {
        dependency: "parts",
        runId: parts[0],
        sourceId: "upstream-parts-1",
        values: { amount: 300 },
      },
      {
        dependency: "parts",
        runId: parts[1],
        sourceId: "upstream-parts-2",
        values: { amount: 450 },
      },
    ]);
    expect(seen[0]?.run).toMatchObject({ runId, contract: { name: "toy_total", version: 1 } });
    const view = await loop.getRun(runId);
    expect(view.status).toBe("review");
    expect(view.reasons.map((reason) => reason.kind)).toEqual(["assist"]);
  });

  it("feeds a blocked submit's findings into the next attempt, as run does", async () => {
    const { loop, runId } = await refilled(summer(2, 1));
    const outcome = await resume(total, runId, summer(2, 1), { api: loop });
    expect(outcome.attempts.map((a) => a.submit.result)).toEqual(["blocked", "review"]);
    expect(seen.at(-1)?.previous?.offerResult.findings.map((f) => f.checkId)).toEqual([
      "total_is_sum",
    ]);
  });

  it("refuses a run that has no refill to answer, another contract's, or another fulfiller's", async () => {
    const { loop, runId, parts } = await refilled();
    const refusal = (promise: Promise<unknown>) =>
      promise.then(
        () => "resumed",
        (error: Error) => error.message,
      );
    expect(await refusal(resume(total, parts[0] ?? "", summer(1), { api: loop }))).toMatch(
      /fills toy_part version 1, not toy_total version 1/,
    );
    expect(await refusal(resume(total, runId, summer(3), { api: loop }))).toMatch(
      /only the fulfiller it started under/,
    );
    await resume(total, runId, summer(1), { api: loop });
    expect(await refusal(resume(total, runId, summer(1), { api: loop }))).toMatch(
      /is review with no refill to answer/,
    );
    expect(await refusal(resume(part, parts[0] ?? "", summer(1), { api: loop }))).toMatch(
      /only the fulfiller it started under/,
    );
  });

  it("leaves the run open and names it when the fulfiller throws", async () => {
    const { loop, runId } = await refilled();
    const broken = defineFulfiller({
      name: "toy_summer",
      version: 1,
      source: import.meta.url,
      config: { off: 0 },
      fulfill: () => {
        throw new Error("synthetic failure");
      },
    });
    const error = await resume(total, runId, broken, { api: loop }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunAttemptError);
    expect((error as RunAttemptError).runId).toBe(runId);
    expect((await loop.getRun(runId)).status).toBe("open");
  });
});

describe("run with upstream runs", () => {
  it("fills the input from the upstream runs and hands the fulfiller the filled input", async () => {
    seen.length = 0;
    let runs = 0;
    const ledger = new MemoryLedger();
    const loop = createLoop({
      ledger,
      contracts: [...TOY_CHAIN],
      now: () => "2026-03-01T09:00:00.000Z",
      newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    });
    const parts: string[] = [];
    for (const [partId, amount] of [
      ["part-001", 300],
      ["part-002", 400],
    ] as const) {
      const { runId } = await loop.startRun("toy_part", { partId });
      await loop.lookup(runId, "get_part", { partId });
      await loop.offer(runId, partOffer(amount));
      await loop.submit(runId, "complete");
      parts.push(runId);
    }

    const outcome = await run(total, {}, summer(1), { api: loop, upstream: { parts } });

    expect(seen[0]?.input).toEqual({ parts: [{ amount: 300 }, { amount: 400 }] });
    expect(seen[0]?.run.upstream?.map(({ runId }) => runId)).toEqual(parts);
    expect(outcome.submit.result).toBe("review");
    const started = (await ledger.events(outcome.runId))[0];
    expect(started?.type === "run_started" && started.upstream?.map((link) => link.runId)).toEqual(
      parts,
    );
  });

  it("refuses an upstream run that can never fill the input, before calling the fulfiller", async () => {
    seen.length = 0;
    const loop = createLoop({
      ledger: new MemoryLedger(),
      contracts: [...TOY_CHAIN],
      now: () => "2026-03-01T09:00:00.000Z",
      newRunId: () => "run-001",
    });
    await expect(
      run(total, {}, summer(1), { api: loop, upstream: { parts: ["run-404"] } }),
    ).rejects.toMatchObject({ code: "invalid_upstream" });
    expect(seen).toHaveLength(0);
  });
});
