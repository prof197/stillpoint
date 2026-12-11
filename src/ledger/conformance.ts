import { describe, expect, it } from "vitest";
import { hashJson } from "../contract/index.ts";
import {
  type Decision,
  type LedgerEvent,
  type LedgerEventOf,
  type Qualification,
  qualifies,
  type ReplayRecord,
  type StoredFinding,
} from "./events.ts";
import { type Ledger, LedgerRefusal, type LedgerRefusalCode } from "./ledger.ts";

/**
 * The behavior every Ledger must have, as a Vitest suite. The in-memory ledger runs it, and so
 * does each storage-backed one, so they can't drift apart. `make` returns an empty ledger.
 */
export function describeLedgerConformance(name: string, make: () => Ledger): void {
  describe(`${name} conforms to Ledger`, () => {
    it("numbers each run's events from 1 and reads them back as appended", async () => {
      const ledger = make();
      const appended = await appendEach(ledger, sampleRun("run-001"));
      expect(appended.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(await ledger.events("run-001")).toEqual(
        sampleRun("run-001").map((event, i) => ({ ...event, seq: i + 1 })),
      );
    });

    it("keeps runs apart", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await ledger.append(start("run-002", "other@1"));
      await ledger.append(lookup("run-002"));
      expect((await ledger.events("run-001")).map((e) => e.seq)).toEqual([1]);
      expect((await ledger.events("run-002")).map((e) => e.seq)).toEqual([1, 2]);
      expect(await ledger.events("run-404")).toEqual([]);
    });

    it("lists runs in the order they started, by population when asked", async () => {
      const ledger = make();
      await ledger.append(start("run-b"));
      await ledger.append(start("run-a", "other@1"));
      await ledger.append(start("run-c"));
      expect((await ledger.runs()).map((r) => r.runId)).toEqual(["run-b", "run-a", "run-c"]);
      expect((await ledger.runs({ population: "toy@1" })).map((r) => r.runId)).toEqual([
        "run-b",
        "run-c",
      ]);
    });

    it("starts every population at assist, with no decision", async () => {
      expect(await make().rungOf("toy@1")).toBe("assist");
    });

    it("moves a population's rung only by a decision, numbering each within it", async () => {
      const ledger = make();
      const promoted = await ledger.decide(decision("toy@1", "promote"));
      expect(promoted).toEqual({ ...decision("toy@1", "promote"), seq: 1 });
      expect(await ledger.rungOf("toy@1")).toBe("auto");
      expect(await ledger.rungOf("other@1")).toBe("assist");
      await ledger.decide(decision("other@1", "keep"));
      await ledger.decide(decision("toy@1", "keep", "auto"));
      await ledger.decide(decision("toy@1", "demote"));
      expect(await ledger.rungOf("toy@1")).toBe("assist");
      expect((await ledger.decisions()).map((d) => [d.population, d.action, d.seq])).toEqual([
        ["toy@1", "promote", 1],
        ["other@1", "keep", 1],
        ["toy@1", "keep", 2],
        ["toy@1", "demote", 3],
      ]);
      expect((await ledger.decisions({ population: "other@1" })).map((d) => d.action)).toEqual([
        "keep",
      ]);
    });

    it("refuses a decision made on a stale view of the rung, and writes nothing", async () => {
      const ledger = make();
      await expectRefusal(ledger.decide(decision("toy@1", "demote")), "stale_decision");
      await expectRefusal(ledger.decide(decision("toy@1", "keep", "auto")), "stale_decision");
      await ledger.decide(decision("toy@1", "promote"));
      await expectRefusal(ledger.decide(decision("toy@1", "promote")), "stale_decision");
      expect(await ledger.decisions()).toHaveLength(1);
      expect(await ledger.rungOf("toy@1")).toBe("auto");
    });

    it("refuses a decision whose rungs don't fit its action, by no person, or on a case that isn't its hash's", async () => {
      const ledger = make();
      const bad: unknown[] = [
        { ...decision("toy@1", "promote"), to: "assist" },
        { ...decision("toy@1", "keep"), to: "auto" },
        { ...decision("toy@1", "demote", "auto"), to: "auto" },
        { ...decision("toy@1", "promote"), by: { kind: "automated", name: "known-values" } },
        { ...decision("toy@1", "promote"), reason: "" },
        {
          ...decision("toy@1", "promote"),
          case: { hash: hashJson({ agreed: 20 }), content: { agreed: 21 } },
        },
      ];
      for (const one of bad) {
        await expectRefusal(ledger.decide(one as Decision), "invalid_event");
      }
      expect(await ledger.decisions()).toEqual([]);
    });

    it("hands out decisions no caller can change", async () => {
      const ledger = make();
      const stored = await ledger.decide(decision("toy@1", "promote"));
      expect(() => {
        (stored as { to: string }).to = "assist";
      }).toThrow();
      const [read] = await ledger.decisions();
      expect(() => {
        (read?.case.content as { agreed: number }).agreed = 0;
      }).toThrow();
      expect(await ledger.rungOf("toy@1")).toBe("auto");
    });

    it("keeps each population's qualifications, numbered within it, in the order recorded", async () => {
      const ledger = make();
      const other = { ...qualification(), population: "toy@1 fulfiller=other@1#cfg-2" };
      const missed = {
        ...qualification(),
        reproduced: 2,
        misses: [{ runId: "run-003", reviewSeq: 4, fields: ["total"] }],
      };
      await ledger.qualify(missed);
      await ledger.qualify(other);
      await ledger.qualify(qualification());
      expect(
        (await ledger.qualifications()).map(({ population, seq }) => [population, seq]),
      ).toEqual([
        [qualification().population, 1],
        [other.population, 1],
        [qualification().population, 2],
      ]);
      const own = await ledger.qualifications({ population: qualification().population });
      expect(own.map(qualifies)).toEqual([false, true]);
      expect(own[0]).toEqual({ ...missed, seq: 1 });
    });

    it("refuses a qualification whose counts don't add up, and writes nothing", async () => {
      const ledger = make();
      await expectRefusal(ledger.qualify({ ...qualification(), reproduced: 2 }), "invalid_event");
      await expectRefusal(
        ledger.qualify({
          ...qualification(),
          reproduced: 2,
          misses: [{ runId: "run-003", reviewSeq: 4, fields: [] }],
        }),
        "invalid_event",
      );
      expect(await ledger.qualifications()).toEqual([]);
    });

    it("keeps a replay run in its own population, scored and never reviewed or settled", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await appendEach(ledger, [replayStart("replay-001"), lookup("replay-001")]);
      await ledger.append(agentOffer("replay-001", { total: 3000, payer: "alpha" }));
      await ledger.append(replayScore("replay-001"));
      await ledger.append({
        ...replayScore("replay-001"),
        by: reviewer,
        fields: [{ field: "payer", outcome: "right" }],
      });
      await expectRefusal(
        ledger.append({ ...settle("replay-001"), via: { type: "submitted", seq: 3 } }),
        "replay_run",
      );
      await expectRefusal(
        ledger.append({
          type: "reviewed",
          runId: "replay-001",
          at: "2026-08-01T09:04:00Z",
          by: reviewer,
          action: "approve",
          offerSeq: 3,
          verdicts: [],
          changes: [],
        }),
        "replay_run",
      );
      expect((await ledger.events("replay-001")).map((e) => e.type)).toEqual([
        "run_started",
        "lookup_called",
        "offer_made",
        "replay_scored",
        "replay_scored",
      ]);
      expect((await ledger.runs({ population: "toy@1" })).map((r) => r.runId)).toEqual(["run-001"]);
      expect(await ledger.cases()).toEqual([]);
    });

    it("refuses a replay score on a live run, and a replay mark outside a replay population", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await expectRefusal(ledger.append(replayScore("run-001")), "not_replay");
      const { replayOf, ...live } = replayStart("run-002");
      await expectRefusal(ledger.append(live), "invalid_event");
      await expectRefusal(
        ledger.append({ ...start("run-003"), replayOf: replayOf ?? REPLAY_OF }),
        "invalid_event",
      );
      expect((await ledger.runs()).map((r) => r.runId)).toEqual(["run-001"]);
    });

    it("refuses a replay score that mixes up who may give which outcome", async () => {
      const ledger = make();
      await ledger.append(replayStart("replay-001"));
      const bad: unknown[] = [
        { ...replayScore("replay-001"), fields: [{ field: "total", outcome: "right" }] },
        {
          ...replayScore("replay-001"),
          by: reviewer,
          fields: [{ field: "total", outcome: "matched" }],
        },
        { ...replayScore("replay-001"), fields: [{ field: "total", outcome: "differed" }] },
        {
          ...replayScore("replay-001"),
          fields: [{ field: "total", outcome: "matched", accepted: 3000 }],
        },
        {
          ...replayScore("replay-001"),
          fields: [
            { field: "total", outcome: "matched" },
            { field: "total", outcome: "new" },
          ],
        },
        { ...replayScore("replay-001"), fields: [] },
      ];
      for (const one of bad) {
        await expectRefusal(ledger.append(one as LedgerEvent), "invalid_event");
      }
      expect(await ledger.events("replay-001")).toHaveLength(1);
    });

    it("refuses a decision or a qualification on a replay population", async () => {
      const ledger = make();
      await expectRefusal(ledger.decide(decision(REPLAY_POPULATION, "promote")), "invalid_event");
      await expectRefusal(
        ledger.qualify({ ...qualification(), population: REPLAY_POPULATION }),
        "invalid_event",
      );
      expect(await ledger.decisions()).toEqual([]);
      expect(await ledger.qualifications()).toEqual([]);
    });

    it("keeps each replay population's records, numbered within it, in the order recorded", async () => {
      const ledger = make();
      const other = { ...replayRecord(), population: "toy@1 fulfiller=other@1#cfg-2 replay" };
      await ledger.recordReplay(replayRecord());
      await ledger.recordReplay(other);
      await ledger.recordReplay({ ...replayRecord(), notReplayable: [] });
      expect(
        (await ledger.replayRecords()).map(({ population, seq }) => [population, seq]),
      ).toEqual([
        [REPLAY_POPULATION, 1],
        [other.population, 1],
        [REPLAY_POPULATION, 2],
      ]);
      const own = await ledger.replayRecords({ population: REPLAY_POPULATION });
      expect(own[0]).toEqual({ ...replayRecord(), seq: 1 });
    });

    it("refuses a replay record outside a replay population, or naming no case, and writes nothing", async () => {
      const ledger = make();
      await expectRefusal(
        ledger.recordReplay({ ...replayRecord(), population: "toy@1 fulfiller=plain@1#cfg-1" }),
        "invalid_event",
      );
      await expectRefusal(
        ledger.recordReplay({ ...replayRecord(), runs: [], notReplayable: [] }),
        "invalid_event",
      );
      expect(await ledger.replayRecords()).toEqual([]);
    });

    it("refuses an event for a run that hasn't started", async () => {
      await expectRefusal(make().append(lookup("run-404")), "unknown_run");
    });

    it("refuses to start a run twice", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      await expectRefusal(ledger.append(start("run-001")), "run_exists");
      expect(await ledger.runs()).toHaveLength(1);
    });

    it("settles a run once", async () => {
      const ledger = make();
      await appendEach(ledger, sampleRun("run-001"));
      await expectRefusal(ledger.append(settle("run-001")), "already_settled");
      expect((await ledger.events("run-001")).filter((e) => e.type === "settled")).toHaveLength(1);
    });

    it("keeps a judgment's answers, its findings on a submit, and a person's answers", async () => {
      const ledger = make();
      const events = judgedRun("run-001");
      await appendEach(ledger, events);
      expect(await ledger.events("run-001")).toEqual(
        events.map((event, i) => ({ ...event, seq: i + 1 })),
      );
    });

    it("appends events across runs all at once, each numbered within its run", async () => {
      const ledger = make();
      await appendEach(ledger, [start("run-001"), start("run-002")]);
      const chain = ["run-001", "run-002"];
      const stored = await ledger.appendAll([
        agentOffer("run-001", { total: 1 }),
        start("run-003"),
        agentOffer("run-003", { total: 3 }),
        { ...settle("run-001"), via: { type: "submitted", seq: 2 }, offerSeq: 2, chain },
        { ...settle("run-002"), via: { type: "submitted", seq: 1 }, offerSeq: 1, chain },
      ]);
      expect(stored.map(({ runId, seq, type }) => [runId, seq, type])).toEqual([
        ["run-001", 2, "offer_made"],
        ["run-003", 1, "run_started"],
        ["run-003", 2, "offer_made"],
        ["run-001", 3, "settled"],
        ["run-002", 2, "settled"],
      ]);
      expect(await ledger.events("run-002")).toEqual([{ ...start("run-002"), seq: 1 }, stored[4]]);
      expect((await ledger.runs()).map((run) => run.runId)).toEqual([
        "run-001",
        "run-002",
        "run-003",
      ]);
    });

    it.each([
      ["a second settlement in the batch", "already_settled"],
      ["a run that hasn't started", "unknown_run"],
      ["a malformed event", "invalid_event"],
    ] as const)("writes nothing when one event is refused: %s", async (what, code) => {
      const ledger = make();
      await appendEach(ledger, [start("run-001"), start("run-002")]);
      const refused: LedgerEvent =
        what === "a second settlement in the batch"
          ? settle("run-002")
          : what === "a run that hasn't started"
            ? agentOffer("run-404", { total: 1 })
            : ({ ...settle("run-002"), values: undefined } as unknown as LedgerEvent);
      await expectRefusal(
        ledger.appendAll([
          start("run-003"),
          agentOffer("run-001", { total: 1 }),
          settle("run-002"),
          refused,
        ]),
        code,
      );
      expect(await ledger.events("run-001")).toHaveLength(1);
      expect(await ledger.events("run-002")).toHaveLength(1);
      expect(await ledger.events("run-003")).toEqual([]);
      expect(await ledger.runs()).toHaveLength(2);
    });

    it("keeps a downstream run's upstream links, its refills and a chain's settlement", async () => {
      const ledger = make();
      const events = chainedRun("run-002");
      await appendEach(ledger, [start("run-001"), ...events]);
      expect(await ledger.events("run-002")).toEqual(
        events.map((event, i) => ({ ...event, seq: i + 1 })),
      );
    });

    it("keeps an act's approval and its performance after the run settles", async () => {
      const ledger = make();
      const events = [...sampleRun("run-001"), ...actOn("run-001")];
      await appendEach(ledger, events);
      expect(await ledger.events("run-001")).toEqual(
        events.map((event, i) => ({ ...event, seq: i + 1 })),
      );
    });

    it("refuses an act approved by anyone but a person", async () => {
      const ledger = make();
      await appendEach(ledger, sampleRun("run-001"));
      const [approved] = actOn("run-001");
      for (const by of [agent, { kind: "automated", name: "replay" }] as const) {
        await expectRefusal(
          ledger.append({ ...approved, by } as unknown as LedgerEvent),
          "invalid_event",
        );
      }
      expect(await ledger.events("run-001")).toHaveLength(sampleRun("run-001").length);
    });

    it("refuses a refill made by anyone but a reviewer", async () => {
      const ledger = make();
      const [first, refill] = chainedRun("run-002");
      await appendEach(ledger, [first] as LedgerEvent[]);
      await expectRefusal(
        ledger.append({ ...(refill as LedgerEvent), by: agent } as LedgerEvent),
        "invalid_event",
      );
      expect(await ledger.events("run-002")).toHaveLength(1);
    });

    it("refuses a judgment answered by anyone but an automated actor", async () => {
      const ledger = make();
      const [first, second, judged] = judgedRun("run-001");
      await appendEach(ledger, [first, second] as LedgerEvent[]);
      for (const by of [agent, { kind: "person", name: "reviewer-one" }]) {
        await expectRefusal(ledger.append({ ...judged, by } as LedgerEvent), "invalid_event");
      }
      expect(await ledger.events("run-001")).toHaveLength(2);
    });

    it("refuses a malformed event and writes nothing", async () => {
      const ledger = make();
      await ledger.append(start("run-001"));
      const bad = { ...lookup("run-001"), at: "yesterday" } as LedgerEvent;
      await expectRefusal(ledger.append(bad), "invalid_event");
      const notJson = {
        ...lookup("run-001"),
        args: { when: new Date(0) },
      } as unknown as LedgerEvent;
      await expectRefusal(ledger.append(notJson), "invalid_event");
      expect(await ledger.events("run-001")).toHaveLength(1);
    });

    it("can't be changed through what it was given or what it returns", async () => {
      const ledger = make();
      const event = start("run-001");
      const stored = await ledger.append(event);
      (event.input as { tripId: string }).tripId = "changed";
      expect(() => {
        (stored as { runId: string }).runId = "changed";
      }).toThrow();
      const [read] = await ledger.events("run-001");
      expect(() => {
        (read?.by as { kind: string }).kind = "person";
      }).toThrow();
      expect(await ledger.events("run-001")).toEqual([{ ...start("run-001"), seq: 1 }]);
    });

    it("writes no case for a run no person reviewed", async () => {
      const ledger = make();
      await appendEach(ledger, [
        start("run-001"),
        agentOffer("run-001", { total: 3000 }),
        { ...settle("run-001"), by: agent, offerSeq: 2, via: { type: "submitted", seq: 2 } },
      ]);
      expect(await ledger.cases()).toEqual([]);
    });

    it("writes an approval as a case", async () => {
      const ledger = make();
      await appendEach(ledger, sampleRun("run-001"));
      expect(await ledger.cases()).toEqual([
        {
          runId: "run-001",
          population: "toy@1",
          contract: { name: "toy", version: 1 },
          input: { tripId: "trip-001" },
          startedAt: "2026-08-01T09:00:00Z",
          lookups: [
            {
              lookup: "get_expenses",
              args: { tripId: "trip-404" },
              result: { ok: false, error: 'No trip has the id "trip-404".' },
            },
          ],
          reviewSeq: 5,
          reviewedAt: "2026-08-01T09:04:00Z",
          agentOfferSeq: 3,
          agentValues: { total: 3000 },
          agentCitations: { total: [{ source: "expenses" }] },
          supplied: [],
          acceptedValues: { total: 3000 },
          acceptedCitations: { total: [{ source: "expenses" }] },
          changedFields: [],
          action: "approve",
          reviewer: { kind: "person", name: "reviewer-one" },
          verdicts: [],
          changes: [],
        },
      ]);
    });

    it("writes a settled correction with its changes, notes, verdicts and override", async () => {
      const ledger = make();
      await appendEach(ledger, correctedRun("run-001"));
      const [labeled, ...rest] = await ledger.cases();
      expect(rest).toEqual([]);
      expect(labeled).toEqual({
        runId: "run-001",
        population: "toy@1",
        contract: { name: "toy", version: 1 },
        input: { tripId: "trip-001" },
        startedAt: "2026-08-01T09:00:00Z",
        lookups: [{ lookup: "get_expenses", args: { tripId: "trip-001" }, result: lookupResult }],
        reviewSeq: 6,
        reviewedAt: "2026-08-01T09:04:00Z",
        agentOfferSeq: 3,
        agentValues: { total: 3000, payer: "alpha" },
        agentCitations: { payer: [{ source: "note-1" }] },
        supplied: [{ sourceId: "note-1", content: "Alpha paid." }],
        acceptedValues: { total: 2500, payer: "alpha" },
        // The citations of the person's offer that settled, as the run recorded its draft.
        acceptedCitations: {},
        changedFields: ["total"],
        action: "correct",
        reviewer: { kind: "person", name: "reviewer-one" },
        verdicts: [{ checkId: "receipts_sum", path: ["total"], verdict: "wrong" }],
        changes: [
          { field: "total", before: 3000, after: 2500, note: "One receipt was counted twice." },
        ],
        overrideReason: "The duplicate receipt trips the sum check.",
      });
    });

    it("labels an automated review as automated, never as a person", async () => {
      const ledger = make();
      const automated = { kind: "automated", name: "known-values" } as const;
      await appendEach(ledger, [
        start("run-001"),
        agentOffer("run-001", { total: 3000 }),
        {
          type: "reviewed",
          runId: "run-001",
          at: "2026-08-01T09:04:00Z",
          by: automated,
          action: "approve",
          offerSeq: 2,
          verdicts: [],
          changes: [],
        },
        {
          type: "settled",
          runId: "run-001",
          at: "2026-08-01T09:04:00Z",
          by: automated,
          offerSeq: 2,
          values: { total: 3000 },
          via: { type: "reviewed", seq: 3 },
        },
      ]);
      const [labeled] = await ledger.cases();
      expect(labeled?.reviewer).toEqual(automated);
      expect(labeled?.acceptedValues).toEqual({ total: 3000 });
    });

    it("writes every review of a run, settled or not, in the order it was made", async () => {
      const ledger = make();
      await appendEach(ledger, [
        start("run-001"),
        agentOffer("run-001", { total: 3000 }),
        personOffer("run-001", { total: 2500 }),
        {
          type: "reviewed",
          runId: "run-001",
          at: "2026-08-01T09:04:00Z",
          by: reviewer,
          action: "correct",
          offerSeq: 3,
          verdicts: [],
          changes: [{ field: "total", before: 3000, after: 2500 }],
        },
        {
          type: "reviewed",
          runId: "run-001",
          at: "2026-08-01T09:06:00Z",
          by: { kind: "person", name: "reviewer-two" },
          action: "reject",
          verdicts: [],
          changes: [],
          reason: "The receipts belong to another trip.",
        },
      ]);
      const cases = await ledger.cases();
      expect(cases.map((c) => [c.reviewSeq, c.action, c.reviewer.name])).toEqual([
        [4, "correct", "reviewer-one"],
        [5, "reject", "reviewer-two"],
      ]);
      for (const labeled of cases) {
        expect(labeled).not.toHaveProperty("acceptedValues");
        expect(labeled).not.toHaveProperty("acceptedCitations");
        expect(labeled.changedFields).toEqual([]);
        expect(labeled.agentValues).toEqual({ total: 3000 });
      }
      expect(cases[0]?.changes).toEqual([{ field: "total", before: 3000, after: 2500 }]);
      expect(cases[1]?.rejectReason).toBe("The receipts belong to another trip.");
    });

    it("lists cases by population, in the order runs started", async () => {
      const ledger = make();
      await appendEach(ledger, correctedRun("run-b"));
      await appendEach(ledger, correctedRun("run-a", "other@1"));
      await ledger.append(start("run-c"));
      await appendEach(ledger, sampleRun("run-d"));
      expect((await ledger.cases()).map((c) => c.runId)).toEqual(["run-b", "run-a", "run-d"]);
      expect((await ledger.cases({ population: "toy@1" })).map((c) => c.runId)).toEqual([
        "run-b",
        "run-d",
      ]);
      expect(await ledger.cases({ population: "none@1" })).toEqual([]);
    });
  });
}

async function expectRefusal(append: Promise<unknown>, code: LedgerRefusalCode): Promise<void> {
  const error = await append.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, `expected a LedgerRefusal with code ${code}`).toBeInstanceOf(LedgerRefusal);
  expect((error as LedgerRefusal).code).toBe(code);
}

/** Appends events one at a time, in order, as a run would. */
async function appendEach(ledger: Ledger, events: readonly LedgerEvent[]) {
  const stored = [];
  for (const event of events) stored.push(await ledger.append(event));
  return stored;
}

const agent = { kind: "agent" } as const;
const content = { tripId: "trip-001", receipts: [{ payer: "alpha", cents: 3000 }] };

function start(runId: string, population = "toy@1"): LedgerEventOf<"run_started"> {
  return {
    type: "run_started",
    runId,
    at: "2026-08-01T09:00:00Z",
    by: agent,
    contract: { name: "toy", version: 1 },
    stillpoint: "0.0.0",
    input: { tripId: "trip-001" },
    client: { name: "example-client", version: "1.2.0" },
    label: "trial",
    population,
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
  };
}

const reviewer = { kind: "person", name: "reviewer-one" } as const;
const lookupResult = {
  ok: true,
  sourceId: "expenses",
  content,
  contentHash: hashJson(content),
} as const;

function lookup(runId: string): LedgerEventOf<"lookup_called"> {
  return {
    type: "lookup_called",
    runId,
    at: "2026-08-01T09:00:01Z",
    by: agent,
    lookup: "get_expenses",
    args: { tripId: "trip-001" },
    result: lookupResult,
  };
}

function offer(
  runId: string,
  by: LedgerEvent["by"],
  values: Record<string, number | string>,
): LedgerEventOf<"offer_made"> {
  const draft = { values, citations: {} };
  return {
    type: "offer_made",
    runId,
    at: "2026-08-01T09:01:00Z",
    by,
    sent: draft,
    supplied: [],
    draft,
    validation: { outcome: "valid", findings: [], missing: [] },
  };
}

const agentOffer = (runId: string, values: Record<string, number | string>) =>
  offer(runId, agent, values);
const personOffer = (runId: string, values: Record<string, number | string>) =>
  offer(runId, reviewer, values);

/**
 * A run a person corrected and settled over a blocker: the agent's offer, a submit to review,
 * the correction stored as the person's offer, the review, and the settlement it made.
 */
function correctedRun(runId: string, population = "toy@1"): LedgerEvent[] {
  return [
    start(runId, population),
    lookup(runId),
    {
      ...agentOffer(runId, { total: 3000, payer: "alpha" }),
      supplied: [
        { sourceId: "note-1", content: "Alpha paid.", contentHash: hashJson("Alpha paid.") },
      ],
      draft: {
        values: { total: 3000, payer: "alpha" },
        citations: { payer: [{ source: "note-1" }] },
      },
    },
    {
      type: "submitted",
      runId,
      at: "2026-08-01T09:02:00Z",
      by: agent,
      mode: "complete",
      offerSeq: 3,
      result: "review",
      reasons: [{ kind: "assist" }],
    },
    personOffer(runId, { total: 2500, payer: "alpha" }),
    {
      type: "reviewed",
      runId,
      at: "2026-08-01T09:04:00Z",
      by: reviewer,
      action: "correct",
      offerSeq: 5,
      verdicts: [{ checkId: "receipts_sum", path: ["total"], verdict: "wrong" }],
      changes: [
        { field: "total", before: 3000, after: 2500, note: "One receipt was counted twice." },
      ],
      override: { reason: "The duplicate receipt trips the sum check." },
    },
    {
      ...settle(runId),
      offerSeq: 5,
      values: { total: 2500, payer: "alpha" },
      via: { type: "reviewed", seq: 6 },
    },
  ];
}

/** A decision by a person, on a case the test makes up, from the rung its action starts at. */
function decision(
  population: string,
  action: Decision["action"],
  from: Decision["from"] = action === "demote" ? "auto" : "assist",
): Decision {
  const to = action === "promote" ? "auto" : action === "demote" ? "assist" : from;
  const content = { population, agreed: 20, clean: 20 };
  return {
    type: "decided",
    population,
    at: "2026-08-02T10:00:00Z",
    by: { kind: "person", name: "reviewer-one" },
    action,
    from,
    to,
    reason: "Twenty clean runs approved unchanged, and nothing unchecked.",
    case: { hash: hashJson(content), content },
  };
}

function settle(runId: string): LedgerEventOf<"settled"> {
  return {
    type: "settled",
    runId,
    at: "2026-08-01T09:05:00Z",
    by: { kind: "person", name: "reviewer-one" },
    offerSeq: 3,
    values: { total: 3000 },
    via: { type: "reviewed", seq: 4 },
  };
}

/** A whole run: start, a failed lookup, an offer, a refused offer, approval, settlement. */
/** A run whose submit was judged: answers once, then a failed call, then a person's review. */
function judgedRun(runId: string): LedgerEvent[] {
  const model = { provider: "anthropic", id: "model-a" };
  const by = { kind: "automated", name: "anthropic/model-a" } as const;
  const key = "a".repeat(64);
  const flag: StoredFinding = {
    checkId: "judgment",
    checkKind: "judgment",
    severity: "flag",
    path: ["total"],
    message: "The total reads oddly.",
    questions: ["totalFits"],
    revise: true,
  };
  return [
    start(runId),
    agentOffer(runId, { total: 3000 }),
    {
      type: "judged",
      runId,
      at: "2026-08-01T09:02:00Z",
      by,
      offerSeq: 2,
      model,
      key,
      result: { ok: true, answers: { totalFits: false }, cached: false },
      costUsd: 0.01,
    },
    {
      type: "submitted",
      runId,
      at: "2026-08-01T09:02:01Z",
      by: agent,
      mode: "complete",
      offerSeq: 2,
      result: "blocked",
      reasons: [{ kind: "revise", finding: flag }],
      judgment: { judgedSeq: 3, findings: [flag] },
    },
    {
      type: "judged",
      runId,
      at: "2026-08-01T09:03:00Z",
      by,
      offerSeq: 2,
      model,
      key,
      result: { ok: false, error: "The model's reply didn't parse." },
      costUsd: 0.01,
    },
    {
      type: "submitted",
      runId,
      at: "2026-08-01T09:03:01Z",
      by: agent,
      mode: "complete",
      offerSeq: 2,
      result: "review",
      reasons: [
        { kind: "revised", findings: [flag] },
        { kind: "judgment_failed", error: "The model's reply didn't parse." },
      ],
    },
    {
      type: "reviewed",
      runId,
      at: "2026-08-01T09:04:00Z",
      by: { kind: "person", name: "reviewer-one" },
      action: "approve",
      offerSeq: 2,
      verdicts: [
        { checkId: "judgment", path: ["total"], questions: ["totalFits"], verdict: "wrong" },
      ],
      changes: [],
      answers: { totalFits: true },
    },
  ];
}

/**
 * A downstream run filled from run-001's offer, refilled after a person corrected that offer,
 * then settled with it as a chain.
 */
function chainedRun(runId: string): LedgerEvent[] {
  const link = {
    dependency: "trips",
    runId: "run-001",
    offerSeq: 3,
    values: { balances: { alice: 500, bob: -500 } },
    sourceId: "upstream-trips-1",
    requirePriorSettlement: false,
  };
  const corrected = { ...link, offerSeq: 5, values: { balances: { alice: 400, bob: -400 } } };
  return [
    { ...start(runId), input: { trips: [link.values] }, upstream: [link] },
    {
      type: "upstream_changed",
      runId,
      at: "2026-08-01T09:05:00Z",
      by: reviewer,
      upstream: [corrected],
      input: { trips: [corrected.values] },
    },
    {
      type: "submitted",
      runId,
      at: "2026-08-01T09:06:00Z",
      by: agent,
      mode: "complete",
      result: "review",
      reasons: [{ kind: "chain", runs: ["run-001"] }],
    },
    {
      type: "reviewed",
      runId,
      at: "2026-08-01T09:07:00Z",
      by: reviewer,
      action: "reject",
      verdicts: [],
      changes: [],
      reason: "Synthetic: nothing to settle.",
    },
  ];
}

/** A person approves sending a run's settled values, and the send runs under that approval. */
function actOn(runId: string): LedgerEvent[] {
  const payloadHash = hashJson({ to: "example-group", total: 3000 });
  return [
    {
      type: "act_approved",
      runId,
      at: "2026-08-01T09:10:00Z",
      by: reviewer,
      act: "send_requests",
      payloadHash,
      inputs: [runId],
    },
    {
      type: "act_performed",
      runId,
      at: "2026-08-01T09:11:00Z",
      by: { kind: "automated", name: "send_requests" },
      act: "send_requests",
      payloadHash,
      approvalSeq: sampleRun(runId).length + 1,
      result: { ok: true, receipt: { sent: 2 } },
    },
  ];
}

const REPLAY_POPULATION = "toy@1 fulfiller=plain@1#cfg-1 replay";
const REPLAY_OF = { runId: "run-001", reviewSeq: 5, version: 1 } as const;

/** A replay of run-001's case by a fulfiller, under the same contract version. */
function replayStart(runId: string): LedgerEventOf<"run_started"> {
  const { client: _, label: __, ...live } = start(runId, REPLAY_POPULATION);
  return {
    ...live,
    fulfiller: { name: "plain", version: 1, configHash: "cfg-1" },
    replayOf: REPLAY_OF,
  };
}

/** The automated score of a replay's draft at seq 3: one field matched, one new. */
function replayScore(runId: string): LedgerEventOf<"replay_scored"> {
  return {
    type: "replay_scored",
    runId,
    at: "2026-08-02T09:00:00Z",
    by: { kind: "automated", name: "replay" },
    offerSeq: 3,
    fields: [
      { field: "total", outcome: "matched" },
      { field: "payer", outcome: "new" },
    ],
  };
}

function replayRecord(): ReplayRecord {
  return {
    type: "replayed",
    population: REPLAY_POPULATION,
    at: "2026-08-02T09:00:00Z",
    by: { kind: "automated", name: "replay" },
    contract: { name: "toy", version: 2 },
    fulfiller: { name: "plain", version: 1, configHash: "cfg-1" },
    runs: [{ runId: "replay-001", of: REPLAY_OF }],
    notReplayable: [
      {
        runId: "run-002",
        reviewSeq: 4,
        version: 1,
        reason: "It called get_expenses with arguments no run recorded",
      },
    ],
  };
}

function qualification(): Qualification {
  return {
    type: "qualified",
    population: "toy@1 fulfiller=plain@1#cfg-1",
    at: "2026-08-02T09:00:00Z",
    by: { kind: "automated", name: "replay" },
    contract: { name: "toy", version: 1 },
    fulfiller: { name: "plain", version: 1, configHash: "cfg-1" },
    cases: { count: 3, hash: hashJson(["run-001.4", "run-002.4", "run-003.4"]) },
    reproduced: 3,
    misses: [],
  };
}

function sampleRun(runId: string): LedgerEvent[] {
  const draft = { values: { total: 3000 }, citations: { total: [{ source: "expenses" }] } };
  return [
    start(runId),
    {
      type: "lookup_called",
      runId,
      at: "2026-08-01T09:00:01Z",
      by: agent,
      lookup: "get_expenses",
      args: { tripId: "trip-404" },
      result: { ok: false, error: 'No trip has the id "trip-404".' },
    },
    {
      type: "offer_made",
      runId,
      at: "2026-08-01T09:01:00Z",
      by: agent,
      sent: draft,
      supplied: [],
      draft,
      validation: { outcome: "valid", findings: [], missing: [] },
    },
    {
      type: "offer_refused",
      runId,
      at: "2026-08-01T09:02:00Z",
      by: agent,
      sent: { values: {}, notes: "see the receipts" },
      error: 'Unrecognized key: "notes"',
    },
    {
      type: "reviewed",
      runId,
      at: "2026-08-01T09:04:00Z",
      by: { kind: "person", name: "reviewer-one" },
      action: "approve",
      offerSeq: 3,
      verdicts: [],
      changes: [],
    },
    { ...settle(runId), via: { type: "reviewed", seq: 5 } },
  ];
}
