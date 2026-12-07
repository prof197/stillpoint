import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { type Ledger, MemoryLedger, type ReadonlyLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import {
  type BuildCase,
  type CaseOptions,
  caseHash,
  type PromotionCase,
} from "../promotion/index.ts";
import { createHandlers, type HandlerOptions } from "./create.ts";
import { FakeReview } from "./fake-review.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";
import { rungHandlers } from "./rungs.ts";

const ORDERS: Record<string, { customer: string; total: number }> = {
  "order-001": { customer: "Customer 1", total: 3000 },
};

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: async ({ orderId }) => {
    const order = ORDERS[orderId];
    if (order === undefined) throw new Error(`No order ${orderId}`);
    return order;
  },
});

const definition = (version: number) =>
  defineContract({
    name: "toy_order",
    version,
    source: import.meta.url,
    description: "The customer and total of one order.",
    input: z.object({ orderId: z.string().min(1) }),
    lookups: [getOrder],
    fields: { customer: extracted(z.string()), total: derived(z.number().int()) },
    checks: [
      {
        id: "total_matches_order",
        severity: "blocker",
        covers: ["total"],
        run: (values, context) => {
          const call = context.recorded("get_order").at(-1);
          return call === undefined || values.total === call.result.total
            ? []
            : [{ path: "total", message: `The order's total is ${call.result.total}` }];
        },
      },
    ],
  });
const v1 = definition(1);
const v2 = definition(2);

const NOW = "2026-03-02T09:00:00.000Z";

/**
 * A stand-in for the case builder, reading what a real case would move with: the population's
 * rung, its runs and its decisions. Any of those changing changes the hash.
 */
const fakeBuild: BuildCase = async (ledger, population, { at }) => {
  const runs = await ledger.runs({ population });
  const decisions = await ledger.decisions({ population });
  const shown: PromotionCase = {
    population,
    contract: { name: "toy_order", version: 1 },
    source: { kind: "direct" },
    rung: await ledger.rungOf(population),
    readAt: at,
    agreement: [
      {
        reviewer: "person",
        clean: runs.length,
        agreed: runs.length,
        lowerBound: undefined,
        live: runs.length,
        replayed: 0,
        approvers: [],
        disagreed: [],
        unjudged: [],
      },
    ],
    carryover: {
      from: [],
      agentView: "no_earlier_version",
      counts: false,
      replayed: 0,
      line: "No earlier version.",
    },
    moved: [],
    unread: { unchecked: ["customer"], unjudged: [] },
    coverage: {
      checked: [{ field: "total", checks: [{ id: "total_matches_order", severity: "blocker" }] }],
      unchecked: ["customer"],
    },
    ruleOfThree: [],
    recency: {
      firstRun: runs[0]?.at,
      lastRun: runs.at(-1)?.at,
      lastReview: undefined,
      callout: undefined,
      clientVersions: [],
    },
    beside: [],
    corrections: [],
    rejects: [],
    rates: [],
    decisions: decisions.map((d) => ({
      at: d.at,
      by: d.by.name,
      action: d.action,
      from: d.from,
      to: d.to,
      reason: d.reason,
      caseHash: d.case.hash,
    })),
  };
  return shown;
};

/** The hash `promote show` would print for a population now. */
const shownHash = async (ledger: ReadonlyLedger, population: string) =>
  caseHash(await fakeBuild(ledger, population, { contracts: [], at: NOW }));

function setup(
  ledger: Ledger = new MemoryLedger(),
  without: readonly ("openLedger" | "now")[] = [],
): { handlers: Handlers; lines: string[]; built: string[]; given: CaseOptions[] } {
  const lines: string[] = [];
  const built: string[] = [];
  const given: CaseOptions[] = [];
  const options: HandlerOptions = {
    openReview: () => new FakeReview(),
    ...(without.includes("openLedger") ? {} : { openLedger: async () => ledger }),
    ...(without.includes("now") ? {} : { now: () => NOW }),
    importModule: async (path) => (path === "toy.ts" ? { v1 } : {}),
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
  };
  const build: BuildCase = (view, population, caseOptions) => {
    built.push(`${population} with ${caseOptions.contracts.map((c) => c.name).join(", ")}`);
    given.push(caseOptions);
    return fakeBuild(view, population, caseOptions);
  };
  // The handler under test, with the fake builder, over everything else createHandlers gives.
  const handlers = { ...createHandlers(options), ...rungHandlers(options, build) };
  return { handlers, lines, built, given };
}

const decision = (
  population: string,
  action: "promote" | "keep" | "demote",
  caseHash: string,
): Parameters<Handlers["decide"]>[0] => ({
  db: "x.db",
  contracts: ["toy.ts"],
  population,
  action,
  by: "Reviewer One",
  reason: "Every clean run agreed.",
  caseHash,
});

async function problemsOf(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CommandFailure);
  return (error as CommandFailure).problems;
}

describe("promote, keep and demote", () => {
  const POPULATION = "toy_order@1 client=client-one@1";

  it("records the decision on the case built now and prints what it did", async () => {
    const ledger = new MemoryLedger();
    const { handlers, lines, built } = setup(ledger);
    const hash = await shownHash(ledger, POPULATION);
    await handlers.decide(decision(POPULATION, "promote", hash));

    expect(built).toEqual([`${POPULATION} with toy_order`]);
    expect(await ledger.decisions()).toMatchObject([
      {
        population: POPULATION,
        at: NOW,
        by: { kind: "person", name: "Reviewer One" },
        action: "promote",
        reason: "Every clean run agreed.",
        case: { hash, content: { population: POPULATION, rung: "assist" } },
      },
    ]);
    expect(await ledger.rungOf(POPULATION)).toBe("auto");

    await handlers.decide(decision(POPULATION, "keep", await shownHash(ledger, POPULATION)));
    const demoteOn = await shownHash(ledger, POPULATION);
    await handlers.decide(decision(POPULATION, "demote", demoteOn));
    expect(await ledger.rungOf(POPULATION)).toBe("assist");
    expect(lines).toEqual([
      `Promoted ${POPULATION} from assist to auto, by Reviewer One, on case ${hash.slice(0, 12)}.`,
      expect.stringMatching(
        /^Kept toy_order@1 client=client-one@1 at auto, by Reviewer One, on case [0-9a-f]{12}\.$/,
      ),
      `Demoted ${POPULATION} from auto to assist, by Reviewer One, on case ${demoteOn.slice(0, 12)}.`,
    ]);
  });

  it("refuses a case that changed since it was read, records nothing and says what to run", async () => {
    const ledger = new MemoryLedger();
    const { handlers, lines } = setup(ledger);
    const read = await shownHash(ledger, POPULATION);
    // A run lands after the person read the case, so the case built now isn't theirs.
    const loop = createLoop({
      ledger,
      contracts: [v1],
      now: () => NOW,
      newRunId: () => "run-001",
    });
    await loop.startRun(
      "toy_order",
      { orderId: "order-001" },
      {
        client: { name: "client-one", version: "1.4.2" },
      },
    );

    const problems = await problemsOf(handlers.decide(decision(POPULATION, "promote", read)));
    expect(problems).toEqual([
      expect.stringContaining(`not the ${read.slice(0, 12)} you read`),
      `The case changed since you read it: run stillpoint promote show "${POPULATION}" again and decide on the hash it prints.`,
    ]);
    expect(await ledger.decisions()).toEqual([]);
    expect(await ledger.rungOf(POPULATION)).toBe("assist");
    expect(lines).toEqual([]);
  });

  it("builds the case again with the answers and labels promote show was given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stillpoint-rungs-"));
    try {
      const key = "a".repeat(64);
      const answers = join(dir, "answers.jsonl");
      const entry = {
        key,
        model: { provider: "anthropic", id: "model-a" },
        answers: { warm: true },
        costUsd: 0.01,
        at: NOW,
      };
      writeFileSync(answers, `${JSON.stringify(entry)}\n`);
      const labels = join(dir, "labels.json");
      const label = {
        labeledBy: "Reviewer One",
        at: NOW,
        contract: { name: "toy_order", version: 1 },
        labels: [{ key, answers: { warm: false } }],
      };
      writeFileSync(labels, JSON.stringify(label));

      const ledger = new MemoryLedger();
      const { handlers, given } = setup(ledger);
      const hash = await shownHash(ledger, POPULATION);
      await handlers.decide({ ...decision(POPULATION, "keep", hash), answers, labels: [labels] });
      expect(given[0]?.answers?.(key)).toEqual({ warm: true });
      expect(given[0]?.answers?.("b".repeat(64))).toBeUndefined();
      expect(given[0]?.blindLabels).toEqual([label]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an action the rung doesn't allow, with the reason", async () => {
    const ledger = new MemoryLedger();
    const { handlers } = setup(ledger);
    const problems = await problemsOf(
      handlers.decide(decision(POPULATION, "demote", await shownHash(ledger, POPULATION))),
    );
    expect(problems).toEqual([`"${POPULATION}" is at assist: demote moves a population from auto`]);
    expect(await ledger.decisions()).toEqual([]);
  });

  it("fails saying what it lacks without a ledger or a clock", async () => {
    const hash = "0".repeat(64);
    const noLedger = setup(new MemoryLedger(), ["openLedger"]);
    expect(
      await problemsOf(noLedger.handlers.decide(decision(POPULATION, "promote", hash))),
    ).toEqual(["stillpoint promote isn't available here: it needs a ledger to open"]);
    const neither = setup(new MemoryLedger(), ["openLedger", "now"]);
    expect(await problemsOf(neither.handlers.decide(decision(POPULATION, "keep", hash)))).toEqual([
      "stillpoint keep isn't available here: it needs a ledger to open and a clock to read",
    ]);
    expect(neither.built).toEqual([]);
  });
});

/** Two loops over one ledger, one per contract version, with run ids unique across both. */
function loops(ledger: Ledger) {
  let runs = 0;
  let ticks = 0;
  const shared = {
    ledger,
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  };
  return {
    1: createLoop({ ...shared, contracts: [v1] }),
    2: createLoop({ ...shared, contracts: [v2] }),
  };
}

type Identity = Parameters<ReturnType<typeof createLoop>["startRun"]>[2];

const cleanOffer = {
  values: { customer: "Customer 1", total: 3000 },
  citations: {
    customer: [{ source: "get_order-1", at: "customer" }],
    total: [{ source: "get_order-1", at: "total" }],
  },
};

/** One clean run, submitted: its population and what the submit said. */
async function cleanRun(loop: ReturnType<typeof createLoop>, identity: Identity) {
  const { runId } = await loop.startRun("toy_order", { orderId: "order-001" }, identity);
  await loop.lookup(runId, "get_order", { orderId: "order-001" });
  await loop.offer(runId, cleanOffer);
  const submitted = await loop.submit(runId, "complete");
  const { population } = await loop.getRun(runId);
  return { runId, population, ...submitted, kinds: submitted.reasons.map((r) => r.kind) };
}

const client = (version: string) => ({ client: { name: "client-one", version } });

describe("populations", () => {
  it("a promotion holds for its population alone: a new contract version or client major starts at assist", async () => {
    const ledger = new MemoryLedger();
    const loop = loops(ledger);
    const { handlers } = setup(ledger);

    const first = await cleanRun(loop[1], client("1.4.2"));
    expect(first).toMatchObject({
      population: "toy_order@1 client=client-one@1",
      result: "review",
      kinds: ["assist"],
    });
    await loop[1].approve(first.runId, { by: "Reviewer One", offerSeq: 3 });
    const promoted = first.population;
    await handlers.decide(decision(promoted, "promote", await shownHash(ledger, promoted)));

    // A clean run in the promoted population settles with no one reading it.
    expect(await cleanRun(loop[1], client("1.4.2"))).toMatchObject({
      population: promoted,
      result: "settled",
      kinds: [],
    });
    // A new minor version of the client is the same population.
    expect(await cleanRun(loop[1], client("1.5.0"))).toMatchObject({
      population: promoted,
      result: "settled",
      kinds: [],
    });
    // The client's next major version is a new population, at assist.
    expect(await cleanRun(loop[1], client("2.0.0"))).toMatchObject({
      population: "toy_order@1 client=client-one@2",
      result: "review",
      kinds: ["assist"],
    });
    // So is the next version of the contract, from the very client that was promoted.
    expect(await cleanRun(loop[2], client("1.4.2"))).toMatchObject({
      population: "toy_order@2 client=client-one@1",
      result: "review",
      kinds: ["assist"],
    });
    expect(await ledger.rungOf("toy_order@1 client=client-one@2")).toBe("assist");
    expect(await ledger.rungOf("toy_order@2 client=client-one@1")).toBe("assist");
    expect(await ledger.rungOf(promoted)).toBe("auto");
  });

  it("counts a 0.x client's minor version as its major", async () => {
    const ledger = new MemoryLedger();
    const loop = loops(ledger);
    const { handlers } = setup(ledger);

    const first = await cleanRun(loop[1], client("0.3.1"));
    expect(first.population).toBe("toy_order@1 client=client-one@0.3");
    await handlers.decide(
      decision(first.population, "promote", await shownHash(ledger, first.population)),
    );

    expect(await cleanRun(loop[1], client("0.3.7"))).toMatchObject({
      population: first.population,
      result: "settled",
    });
    expect(await cleanRun(loop[1], client("0.4.0"))).toMatchObject({
      population: "toy_order@1 client=client-one@0.4",
      result: "review",
      kinds: ["assist"],
    });
  });

  it("starts a fulfiller's new version or configuration at assist", async () => {
    const ledger = new MemoryLedger();
    const loop = loops(ledger);
    const { handlers } = setup(ledger);
    const fulfiller = (version: number, configHash: string) => ({
      fulfiller: { name: "fulfiller-one", version, configHash },
    });

    const first = await cleanRun(loop[1], fulfiller(1, "cfg-a"));
    expect(first.population).toBe("toy_order@1 fulfiller=fulfiller-one@1#cfg-a");
    await handlers.decide(
      decision(first.population, "promote", await shownHash(ledger, first.population)),
    );

    expect(await cleanRun(loop[1], fulfiller(1, "cfg-a"))).toMatchObject({ result: "settled" });
    expect(await cleanRun(loop[1], fulfiller(2, "cfg-a"))).toMatchObject({
      population: "toy_order@1 fulfiller=fulfiller-one@2#cfg-a",
      kinds: ["assist"],
    });
    expect(await cleanRun(loop[1], fulfiller(1, "cfg-b"))).toMatchObject({
      population: "toy_order@1 fulfiller=fulfiller-one@1#cfg-b",
      kinds: ["assist"],
    });
  });
});

describe("no rung changes without a decision", () => {
  type Ending = "approve" | "correct" | "reject" | "exhausted";
  const ending = fc.constantFrom<Ending>("approve", "correct", "reject", "exhausted");
  const run = fc.record({ major: fc.constantFrom("1", "2"), ending });

  it("leaves every population at assist through any runs, reviews and settlements", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(run, { minLength: 1, maxLength: 12 }), async (plan) => {
        const ledger = new MemoryLedger();
        const loop = loops(ledger)[1];
        for (const step of plan) {
          const identity = client(`${step.major}.0.0`);
          const { runId } = await loop.startRun("toy_order", { orderId: "order-001" }, identity);
          await loop.lookup(runId, "get_order", { orderId: "order-001" });
          const offer =
            step.ending === "exhausted"
              ? { ...cleanOffer, values: { ...cleanOffer.values, total: 1 } }
              : cleanOffer;
          await loop.offer(runId, offer);
          // A blocked run reaches a person once its blocked submits reach the limit, 3.
          let submitted = await loop.submit(runId, "complete");
          while (submitted.result === "blocked") submitted = await loop.submit(runId, "complete");
          expect(submitted.result).toBe("review");
          const reviewed =
            step.ending === "correct" || step.ending === "exhausted"
              ? await loop.correct(runId, { by: "Reviewer One", values: { total: 3000 } })
              : step.ending === "approve"
                ? await loop.approve(runId, { by: "Reviewer One", offerSeq: 3 })
                : await loop.reject(runId, { by: "Reviewer One", reason: "Wrong order." });
          expect(reviewed.status).toBe(step.ending === "reject" ? "rejected" : "settled");
        }
        expect(await ledger.decisions()).toEqual([]);
        const populations = new Set((await ledger.runs()).map((start) => start.population));
        for (const population of populations) {
          expect(await ledger.rungOf(population)).toBe("assist");
        }
      }),
      { numRuns: 25 },
    );
  });
});
