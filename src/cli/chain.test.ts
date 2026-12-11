import { describe, expect, it } from "vitest";
import type { AnyContract } from "../contract/index.ts";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop, RunError } from "../loop/index.ts";
import { part, partOffer, TOY_CHAIN, total, totalOffer } from "../loop/toy-chain.ts";
import { createHandlers } from "./create.ts";
import { CommandFailure } from "./handlers.ts";

// The review commands over a real loop and a chain of toy runs: two parts fanning into a total,
// all at assist, so the chain waits for one review.
async function setup() {
  const ledger = new MemoryLedger();
  let runs = 0;
  let ticks = 0;
  const loopWith = (contracts: readonly AnyContract[]) =>
    createLoop({
      ledger,
      contracts,
      now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
      newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
    });
  const agent = loopWith(TOY_CHAIN);
  const parts: string[] = [];
  for (const [partId, amount] of [
    ["part-001", 300],
    ["part-002", 400],
  ] as const) {
    const { runId } = await agent.startRun("toy_part", { partId });
    await agent.lookup(runId, "get_part", { partId });
    await agent.offer(runId, partOffer(amount));
    await agent.submit(runId, "complete");
    parts.push(runId);
  }
  const { runId: sum } = await agent.startRun("toy_total", {}, { upstream: { parts } });
  await agent.offer(sum, totalOffer(700, 2));
  await agent.submit(sum, "complete");

  const lines: string[] = [];
  const handlers = createHandlers({
    // As the real command does: a review loop hosts only the contracts it's given.
    openReview: (_db, contracts) => loopWith(contracts),
    importModule: async (path) => (path === "parts.ts" ? { part } : { part, total }),
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
  });
  const [a = "", b = ""] = parts;
  return { agent, handlers, lines, a, b, sum, ledger };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

describe("reviewing a chain from the command line", () => {
  it("lists the chain once, with what it waits on", async () => {
    const { handlers, lines, a, b, sum } = await setup();
    await handlers.reviewList({ db: "x.db" });
    expect(lines.slice(-6)).toEqual([
      "",
      "Chains, each reviewed together and settled together",
      `  ${a}, ${b}, ${sum}`,
      `    ${a} waits for a person's decision.`,
      `    ${b} waits for a person's decision.`,
      `    ${sum} waits for a person's decision.`,
    ]);
  });

  it("reports an approval that waits for the chain as done, not as a failure", async () => {
    const { handlers, lines, a, b, sum, ledger } = await setup();
    await handlers.approve({ db: "x.db", runId: a, by: "reviewer-one", offer: 1, verdicts: [] });
    expect(lines).toEqual([
      `${a} approved by reviewer-one.`,
      `${a} settles with its chain, which waits on:`,
      `  ${b} waits for a person's decision.`,
      `  ${sum} waits for a person's decision.`,
    ]);
    expect((await ledger.events(a)).some((e) => e.type === "settled")).toBe(false);
  });

  it("sends a refilled run back to its agent, says so, and approves the rest once it resubmits", async () => {
    const { agent, handlers, lines, a, b, sum, ledger } = await setup();
    // The total's contract isn't loaded, so its input can't be filled again: refused, unrecorded.
    const unhosted = await failureOf(
      handlers.correct({
        db: "x.db",
        contracts: ["parts.ts"],
        runId: b,
        by: "reviewer-one",
        values: { amount: 450 },
        notes: {},
        cites: ["amount=get_part-1"],
        verdicts: [],
      }),
    );
    expect(unhosted).toBeInstanceOf(RunError);
    expect((unhosted as RunError).message).toMatch(/doesn't host its contract, toy_total/);
    await handlers.correct({
      db: "x.db",
      contracts: ["chain.ts"],
      runId: b,
      by: "reviewer-one",
      values: { amount: 450 },
      notes: {},
      cites: ["amount=get_part-1"],
      verdicts: [],
    });
    expect(lines).toEqual([
      `${b} corrected by reviewer-one.`,
      `${b} settles with its chain, which waits on:`,
      `  ${a} waits for a person's decision.`,
      `  ${sum} went back to its agent for a new offer after a correction upstream filled its input again; the chain waits for its submit, or for a person to correct it directly.`,
    ]);

    lines.length = 0;
    await handlers.reviewList({ db: "x.db" });
    expect(lines).toContain(`  ${sum}  toy_total@1  back with its agent: amount corrected in ${b}`);
    lines.length = 0;
    await handlers.reviewShow({ db: "x.db", runId: sum });
    expect(lines[0]).toBe(`${sum}  toy_total@1  open`);
    expect(lines).toContain(
      `  refilled: a person corrected amount in upstream ${b}, which this run's input reads, so its draft is stale; it went back to its agent for a new offer and its chain waits for that submit, unless you correct it directly`,
    );
    // The stale draft's findings are as it's judged now, against the refilled input.
    expect(lines.some((line) => line.startsWith("  blocker  total_is_sum  total"))).toBe(true);
    expect(lines).toContain(
      `To correct it in its agent's place: stillpoint correct ${sum} <field=value...> --by <name> --contracts <modules...>`,
    );
    expect(lines.some((line) => line.startsWith("To approve offer"))).toBe(false);

    // Approve-the-rest approves the clean run and leaves the total, back with its agent.
    lines.length = 0;
    await handlers.approveRest({ db: "x.db", runId: a, by: "reviewer-one" });
    expect(lines).toEqual([
      `Approved ${a} by reviewer-one, each on its own run.`,
      "Left for a decision, one run at a time:",
      `  ${sum} went back to its agent after a correction upstream filled its input again: wait for its new submit, or correct it`,
    ]);

    await agent.offer(sum, totalOffer(750, 2));
    await agent.submit(sum, "complete");
    lines.length = 0;
    await handlers.approveRest({ db: "x.db", runId: a, by: "reviewer-one" });
    expect(lines).toEqual([
      `Approved ${sum} by reviewer-one, each on its own run.`,
      `${a} settled with its chain.`,
    ]);
    for (const id of [a, b, sum]) {
      expect((await ledger.events(id)).at(-1)).toMatchObject({
        type: "settled",
        chain: [a, b, sum],
      });
    }
  });

  it("still fails a correction that leaves a blocker standing", async () => {
    const { handlers, sum } = await setup();
    const failed = await failureOf(
      handlers.correct({
        db: "x.db",
        contracts: ["chain.ts"],
        runId: sum,
        by: "reviewer-one",
        values: { total: 1 },
        notes: {},
        cites: [],
        verdicts: [],
      }),
    );
    expect(failed).toBeInstanceOf(CommandFailure);
    expect((failed as CommandFailure).problems[0]).toBe(`${sum} isn't settled: it is review.`);
  });
});
