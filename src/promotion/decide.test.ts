import { describe, expect, it } from "vitest";
import { type Decision, MemoryLedger, type Rung, type StoredDecision } from "../ledger/index.ts";
import { caseHash, hashedPart } from "./case/hash.ts";
import type { PromotionCase } from "./case/types.ts";
import { decide } from "./decide.ts";
import { type DecisionInput, PromotionError, type PromotionErrorCode } from "./types.ts";

const POPULATION = "toy_order@1 client=client-one@1";
const AT = "2026-03-02T09:00:00.000Z";

/** A synthetic case; decide reads only its population, rung and hash. */
function sampleCase(rung: Rung = "assist", population = POPULATION): PromotionCase {
  return {
    population,
    contract: { name: "toy_order", version: 1 },
    source: { kind: "client", name: "client-one", major: "1", versions: ["1.4.2"] },
    rung,
    readAt: "2026-03-02T08:59:00.000Z",
    agreement: [
      {
        reviewer: "person",
        clean: 0,
        agreed: 0,
        // No clean run yet, so no bound: the member the stored case must drop to stay JSON.
        lowerBound: undefined,
        live: 0,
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
    ruleOfThree: [{ agreement: 0.95, cleanRuns: 59 }],
    recency: {
      firstRun: undefined,
      lastRun: undefined,
      lastReview: undefined,
      callout: undefined,
      clientVersions: [],
    },
    beside: [],
    corrections: [],
    rejects: [],
    rates: [],
    decisions: [],
  };
}

const input = (
  shown: PromotionCase,
  action: DecisionInput["action"] = "promote",
  overrides: Partial<DecisionInput> = {},
): DecisionInput => ({
  population: shown.population,
  action,
  by: "Reviewer One",
  reason: "Sixty clean runs agreed, none corrected.",
  caseHash: caseHash(shown),
  ...overrides,
});

async function refusal(promise: Promise<unknown>): Promise<PromotionErrorCode> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof PromotionError)) {
    throw new Error(`Expected a PromotionError, got ${String(error)}`);
  }
  return error.code;
}

describe("decide", () => {
  it("records the named person, their reason and the case they read, and moves the rung", async () => {
    const ledger = new MemoryLedger();
    const shown = sampleCase();
    const stored = await decide(ledger, shown, input(shown), AT);

    const recorded = await ledger.decisions();
    expect(recorded).toEqual([stored]);
    expect(stored).toEqual({
      type: "decided",
      seq: 1,
      population: POPULATION,
      at: AT,
      by: { kind: "person", name: "Reviewer One" },
      action: "promote",
      from: "assist",
      to: "auto",
      reason: "Sixty clean runs agreed, none corrected.",
      case: { hash: caseHash(shown), content: expect.any(Object) },
    });
    // The case reads back as shown, less its undefined members and the instant it was read at,
    // which the decision's own time replaces, and still hashes to its hash.
    const content = recorded[0]?.case.content as unknown as PromotionCase;
    const { readAt: _readAt, ...evidence } = shown;
    expect(content).toEqual(evidence);
    expect(content).not.toHaveProperty("readAt");
    expect(content.agreement[0]).not.toHaveProperty("lowerBound");
    expect(caseHash(content)).toBe(caseHash(shown));
    expect(await ledger.rungOf(POPULATION)).toBe("auto");
  });

  it("keeps a population where it is, at either rung, and demotes one at auto", async () => {
    const ledger = new MemoryLedger();
    const atAssist = sampleCase("assist");
    await decide(ledger, atAssist, input(atAssist, "keep"), AT);
    expect(await ledger.rungOf(POPULATION)).toBe("assist");

    await decide(ledger, atAssist, input(atAssist, "promote"), "2026-03-02T09:01:00.000Z");
    const atAuto = sampleCase("auto");
    await decide(ledger, atAuto, input(atAuto, "keep"), "2026-03-02T09:02:00.000Z");
    expect(await ledger.rungOf(POPULATION)).toBe("auto");

    await decide(ledger, atAuto, input(atAuto, "demote"), "2026-03-02T09:03:00.000Z");
    expect(await ledger.rungOf(POPULATION)).toBe("assist");
    expect((await ledger.decisions()).map((d) => [d.seq, d.action, d.from, d.to])).toEqual([
      [1, "keep", "assist", "assist"],
      [2, "promote", "assist", "auto"],
      [3, "keep", "auto", "auto"],
      [4, "demote", "auto", "assist"],
    ]);
  });

  it("refuses a decision on a replay population, naming the live one", async () => {
    const ledger = new MemoryLedger();
    const shown = sampleCase("assist", `${POPULATION} replay`);
    await expect(decide(ledger, shown, input(shown), AT)).rejects.toThrow(
      `decide on "${POPULATION}"`,
    );
    expect(await refusal(decide(ledger, shown, input(shown), AT))).toBe("invalid_decision");
    expect(await ledger.decisions()).toEqual([]);
  });

  describe("refuses, and writes nothing,", () => {
    async function expectNothingWritten(
      ledger: MemoryLedger,
      before: readonly StoredDecision[],
      rung: Rung,
    ) {
      expect(await ledger.decisions()).toEqual(before);
      expect(await ledger.rungOf(POPULATION)).toBe(rung);
    }

    it("when the hash named isn't the case's now", async () => {
      const ledger = new MemoryLedger();
      const read = sampleCase();
      // A review landed after the person read the case, so the case built now differs.
      const now = { ...read, recency: { ...read.recency, lastReview: AT } };
      expect(await refusal(decide(ledger, now, input(read), AT))).toBe("stale_case");
      await expectNothingWritten(ledger, [], "assist");
    });

    it("but accepts the case built again later, when only the instant it's read at differs", async () => {
      const ledger = new MemoryLedger();
      const read = sampleCase();
      const rebuilt = { ...read, readAt: AT };
      const stored = await decide(ledger, rebuilt, input(read), AT);
      expect(stored.case.hash).toBe(caseHash(read));
    });

    it("when the case is for another population", async () => {
      const ledger = new MemoryLedger();
      const other = sampleCase("assist", "toy_order@1 client=client-two@1");
      const named = input(other, "promote", { population: POPULATION });
      expect(await refusal(decide(ledger, other, named, AT))).toBe("stale_case");
      await expectNothingWritten(ledger, [], "assist");
    });

    it("when the case shows a rung a decision has moved the population from since", async () => {
      const ledger = new MemoryLedger();
      const read = sampleCase("assist");
      await decide(ledger, read, input(read, "promote"), AT);
      const before = await ledger.decisions();
      // The same case, hash and all, offered again after the promotion it led to.
      expect(await refusal(decide(ledger, read, input(read, "keep"), AT))).toBe("stale_case");
      await expectNothingWritten(ledger, before, "auto");
    });

    it("when the action doesn't fit the rung", async () => {
      const ledger = new MemoryLedger();
      const atAssist = sampleCase("assist");
      expect(await refusal(decide(ledger, atAssist, input(atAssist, "demote"), AT))).toBe(
        "invalid_decision",
      );
      await expectNothingWritten(ledger, [], "assist");

      await decide(ledger, atAssist, input(atAssist, "promote"), AT);
      const before = await ledger.decisions();
      const atAuto = sampleCase("auto");
      expect(await refusal(decide(ledger, atAuto, input(atAuto, "promote"), AT))).toBe(
        "invalid_decision",
      );
      await expectNothingWritten(ledger, before, "auto");
    });

    it.each([
      ["no person", { by: "" }],
      ["no reason", { reason: "" }],
      ["no population", { population: "" }],
      ["a hash that isn't one", { caseHash: "abc123" }],
      ["an action that isn't one", { action: "approve" as DecisionInput["action"] }],
    ])("when the decision has %s", async (_, overrides) => {
      const ledger = new MemoryLedger();
      const shown = sampleCase();
      expect(await refusal(decide(ledger, shown, input(shown, "promote", overrides), AT))).toBe(
        "invalid_decision",
      );
      await expectNothingWritten(ledger, [], "assist");
    });

    it("when another decision is recorded between reading the rung and deciding", async () => {
      // A ledger that records a rival decision the moment this one reads the rung: the race
      // the ledger's own stale check settles.
      class RacingLedger extends MemoryLedger {
        #raced = false;
        override async rungOf(population: string): Promise<Rung> {
          const rung = await super.rungOf(population);
          if (!this.#raced) {
            this.#raced = true;
            const rival = sampleCase("assist");
            const decision: Decision = {
              type: "decided",
              population,
              at: AT,
              by: { kind: "person", name: "Reviewer Two" },
              action: "promote",
              from: "assist",
              to: "auto",
              reason: "Decided first.",
              case: {
                hash: caseHash(rival),
                content: JSON.parse(JSON.stringify(hashedPart(rival))),
              },
            };
            await super.decide(decision);
          }
          return rung;
        }
      }
      const ledger = new RacingLedger();
      const shown = sampleCase("assist");
      expect(await refusal(decide(ledger, shown, input(shown, "keep"), AT))).toBe("stale_case");
      const recorded = await ledger.decisions();
      expect(recorded.map((d) => d.by.name)).toEqual(["Reviewer Two"]);
    });
  });
});
