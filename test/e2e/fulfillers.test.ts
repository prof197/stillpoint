import {
  type Attempt,
  createLoop,
  type FulfillContext,
  type Fulfiller,
  MemoryLedger,
  type OfferInput,
  run,
  scriptedFulfiller,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import {
  blockedGolden,
  type Example,
  examples,
  expectedReasons,
  findingKey,
  fixtureOf,
  type GoldenCase,
  goldenNamed,
  lookUp,
  offerFor,
  reasonKeys,
} from "./goldens.ts";
import { goldenJudgment } from "./judgment.ts";

// The developer's side: scripted fulfillers, built from the golden offers and with no model,
// fill each example through the run wrapper, in process over an in-memory ledger.

const REVIEWER = "reviewer-one";

// The judgment answers each golden offer as it says, so a judged example routes as the evals do.
const judgment = await goldenJudgment(examples);

/**
 * Plays the golden offers in order, one per attempt, all on the first one's fixture. Its
 * lookups and supplied text go in once, on the first attempt, and later attempts cite the same
 * sources, as a fulfiller that kept its own notes would.
 */
function replay(example: Example, ids: readonly string[]): Fulfiller {
  const [first] = ids;
  if (first === undefined) throw new Error("a replay needs a golden offer");
  const fixture = fixtureOf(example, goldenNamed(example, first));
  let sources: Map<string, string> | undefined;
  const step =
    (id: string) =>
    async (context: FulfillContext): Promise<OfferInput> => {
      sources ??= await lookUp(fixture, context.lookup);
      const offer = offerFor(goldenNamed(example, id), fixture, sources);
      return context.attempt === 1 ? offer : { ...offer, supplied: [] };
    };
  return scriptedFulfiller({
    name: "golden_replay",
    // The script itself, so a different script is a different population.
    config: { example: example.name, goldens: [...ids] },
    steps: ids.map(step),
  });
}

function setUp(example: Example) {
  const ledger = new MemoryLedger();
  let runs = 0;
  const loop = createLoop({
    ledger,
    contracts: [example.contract],
    judgment,
    now: () => "2026-01-01T09:00:00Z",
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  const fill = (fulfiller: Fulfiller, input: unknown) =>
    run(example.contract, input, fulfiller, { api: loop, label: "e2e-wrapper" });
  return { ledger, loop, fill };
}

function inputOf(example: Example, id: string): unknown {
  return fixtureOf(example, goldenNamed(example, id)).input;
}

function firstWhere(example: Example, test: (golden: GoldenCase) => boolean): GoldenCase {
  const found = example.golden.find(test);
  if (found === undefined) throw new Error(`${example.name}: no golden offer fits`);
  return found;
}

/** A blocked golden offer and a settled one on the same fixture that replaces every field. */
function blockedThenSettled(example: Example): [GoldenCase, GoldenCase] {
  for (const blocked of example.golden) {
    if (blocked.golden.expected.route !== "blocked") continue;
    const fields = Object.keys(blocked.golden.offer.values);
    const settled = example.golden.find(
      ({ golden }) =>
        golden.expected.route === "settled" &&
        golden.fixture === blocked.golden.fixture &&
        fields.every((field) => Object.hasOwn(golden.offer.values, field)),
    );
    if (settled !== undefined) return [blocked, settled];
  }
  throw new Error(`${example.name}: no blocked and settled golden offers share a fixture`);
}

const keysOf = (attempt: Attempt | undefined) => ({
  result: attempt?.submit.result,
  reasons: reasonKeys(attempt?.submit.reasons ?? []),
});

describe.each(examples)("$name", (example) => {
  it("waits at assist on a clean offer, then settles on approval", async () => {
    const { id, golden } = firstWhere(example, ({ golden }) => golden.expected.route === "settled");
    const { loop, fill } = setUp(example);
    const outcome = await fill(replay(example, [id]), inputOf(example, id));

    expect(outcome.attempts).toHaveLength(1);
    expect(keysOf(outcome.attempts[0])).toEqual({ result: "review", reasons: ["assist"] });
    const offerSeq = outcome.attempts[0]?.offerResult.offerSeq ?? 0;
    expect(await loop.approve(outcome.runId, { by: REVIEWER, offerSeq })).toMatchObject({
      status: "settled",
      values: golden.offer.values,
    });
    expect(await loop.getRun(outcome.runId)).toMatchObject({
      status: "settled",
      values: golden.offer.values,
    });
  });

  it("goes to review on a flag", async () => {
    const { id, golden } = firstWhere(
      example,
      ({ golden }) =>
        golden.expected.route === "review" &&
        golden.submit === "complete" &&
        golden.expected.findings.some((finding) => finding.severity === "flag"),
    );
    const { fill } = setUp(example);
    const outcome = await fill(replay(example, [id]), inputOf(example, id));

    expect(outcome.attempts).toHaveLength(1);
    expect(keysOf(outcome.attempts[0])).toEqual({
      result: "review",
      reasons: expectedReasons(golden),
    });
  });

  it("is blocked, then settles once the fed-back findings are answered", async () => {
    const [blocked, settled] = blockedThenSettled(example);
    const { loop, fill } = setUp(example);
    let fedBack: Attempt | undefined;
    const script = replay(example, [blocked.id, settled.id]);
    // The second attempt sees the first's findings before it offers again.
    const fulfiller = scriptedFulfiller({
      name: script.name,
      config: script.config,
      steps: [
        (context) => script.fulfill(context),
        (context) => {
          fedBack = context.previous;
          return script.fulfill(context);
        },
      ],
    });
    const outcome = await fill(fulfiller, inputOf(example, blocked.id));

    expect(fedBack).toBe(outcome.attempts[0]);
    expect(fedBack?.offerResult.findings.map(findingKey).sort()).toEqual(
      blocked.golden.expected.findings.map(findingKey).sort(),
    );
    expect(keysOf(fedBack)).toEqual({
      result: "blocked",
      reasons: expectedReasons(blocked.golden),
    });
    expect(outcome.attempts).toHaveLength(2);
    expect(keysOf(outcome.attempts[1])).toEqual({ result: "review", reasons: ["assist"] });

    const offerSeq = outcome.attempts[1]?.offerResult.offerSeq ?? 0;
    const approved = await loop.approve(outcome.runId, { by: REVIEWER, offerSeq });
    expect(approved).toMatchObject({ status: "settled", values: settled.golden.offer.values });
  });

  it("is suspended for exhaustion at the blocked-submit limit", async () => {
    const { id, golden } = blockedGolden(example);
    const { loop, fill } = setUp(example);
    const outcome = await fill(replay(example, [id, id, id]), inputOf(example, id));

    const blockers = expectedReasons(golden);
    expect(outcome.attempts.map(keysOf)).toEqual([
      { result: "blocked", reasons: blockers },
      { result: "blocked", reasons: blockers },
      { result: "review", reasons: [...blockers, "exhausted 3 of 3"].sort() },
    ]);
    expect(await loop.getRun(outcome.runId)).toMatchObject({ status: "review" });
  });

  it("records the fulfiller's identity and configuration hash on run_started", async () => {
    const [blocked, settled] = blockedThenSettled(example);
    const { ledger, fill } = setUp(example);
    const one = replay(example, [settled.id]);
    const two = replay(example, [blocked.id, settled.id]);
    expect(one.configHash).not.toBe(two.configHash);

    for (const fulfiller of [one, two]) {
      const { runId } = await fill(fulfiller, inputOf(example, settled.id));
      const [start] = await ledger.events(runId);
      expect(start).toMatchObject({
        type: "run_started",
        label: "e2e-wrapper",
        fulfiller: { name: "golden_replay", version: 1, configHash: fulfiller.configHash },
      });
      expect(start?.type === "run_started" && start.population).toContain(
        `#${fulfiller.configHash}`,
      );
    }
  });
});
