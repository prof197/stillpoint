import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  extracted,
  hashJson,
  lookup,
  type Source,
} from "../contract/index.ts";
import {
  type Draft,
  MemoryLedger,
  populationKey,
  type Reason,
  recordFinding,
} from "../ledger/index.ts";
import {
  createLoop,
  EMPTY_DRAFT,
  explainReason,
  mergeOffer,
  type OfferInput,
  type OfferResult,
  offerInputSchema,
  type RunApi,
  RunError,
  type RunView,
  routeOf,
  type SubmitResult,
} from "../loop/index.ts";
import { coverage, validate } from "../validate/index.ts";
import {
  defineFulfiller,
  type FulfillContext,
  RunAttemptError,
  run,
  type ScriptStep,
  scriptedFulfiller,
} from "./index.ts";

const findItem = lookup({
  name: "find_item",
  description: "One catalog item by id.",
  input: z.object({ id: z.string() }),
  output: z.object({ label: z.string(), cents: z.number().int() }),
  run: ({ id }) => ({ label: `Item ${id}`, cents: 1200 }),
});

const itemNote = defineContract({
  name: "item_note",
  version: 1,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string(), locale: z.string().default("en") }),
  lookups: [findItem],
  fields: {
    label: extracted(z.string()),
    cents: extracted(z.number().int()),
    note: derived(z.string()),
  },
  checks: [
    {
      id: "note_names_label",
      severity: "blocker",
      covers: ["label", "note"],
      run: (v) => (v.note.includes(v.label) ? [] : [{ path: "note", message: "Name the item." }]),
    },
    {
      id: "note_is_short",
      severity: "flag",
      covers: ["note"],
      run: (v) => (v.note.length <= 40 ? [] : [{ path: "note", message: "Keep it short." }]),
    },
  ],
});

interface FakeRun {
  readonly input: unknown;
  readonly options: Parameters<RunApi["startRun"]>[2];
  readonly sources: Source[];
  draft: Draft;
  offerSeq: number;
  last: OfferResult | undefined;
  blockedSubmits: number;
  status: RunView["status"];
  reasons: Reason[];
  values?: Record<string, z.core.util.JSONType>;
}

/**
 * A stand-in for the loop, built from the real validation and routing so findings are honest:
 * offers add up into a draft, every lookup is recorded as a source, and submits follow the
 * submit rules at either rung, with the blocked-submit limit. `neverSuspend` breaks that limit,
 * as a faulty loop would.
 */
function fakeApi(
  contract: AnyContract,
  { rung = "auto", limit = 3, neverSuspend = false } = {} as {
    rung?: "assist" | "auto";
    limit?: number;
    neverSuspend?: boolean;
  },
) {
  const runs = new Map<string, FakeRun>();
  const calls: string[] = [];
  const get = (runId: string): FakeRun => {
    const found = runs.get(runId);
    if (found === undefined) throw new RunError("unknown_run", `No run ${runId}.`);
    return found;
  };
  const open = (runId: string): FakeRun => {
    const found = get(runId);
    if (found.status !== "open") throw new RunError("run_closed", `Run ${runId} is closed.`);
    return found;
  };
  const view = (runId: string, r: FakeRun): RunView => ({
    runId,
    contract: { name: contract.name, version: contract.version },
    population: "fake",
    status: r.status,
    reasons: r.reasons.map(explainReason),
    ...(r.values === undefined ? {} : { values: r.values }),
  });

  const api: RunApi = {
    async startRun(name, input, options) {
      calls.push("startRun");
      if (name !== contract.name) throw new RunError("unknown_contract", `No ${name}.`);
      const parsed = contract.input.safeParse(input);
      if (!parsed.success) throw new RunError("invalid_input", parsed.error.message);
      const runId = `run-${String(runs.size + 1).padStart(3, "0")}`;
      runs.set(runId, {
        input: parsed.data,
        options,
        sources: [],
        draft: EMPTY_DRAFT,
        offerSeq: 0,
        last: undefined,
        blockedSubmits: 0,
        status: "open",
        reasons: [],
      });
      return {
        runId,
        contract: { name: contract.name, version: contract.version },
        fields: Object.entries(contract.fields).map(([field, { kind }]) => ({ name: field, kind })),
        checks: contract.checks.map((check) => ({
          id: check.id,
          severity: check.severity,
          covers: [...check.covers],
          gate: check.gate ?? false,
        })),
        unchecked: [...coverage(contract).unchecked],
        judged: [],
        blockedSubmitLimit: limit,
      };
    },
    async lookup(runId, name, args) {
      calls.push(`lookup ${name}`);
      const r = open(runId);
      const declared = contract.lookups.find((l) => l.name === name);
      if (declared === undefined) throw new RunError("unknown_lookup", `No lookup ${name}.`);
      const parsedArgs = declared.input.parse(args);
      const result = declared.output.parse(await declared.run(parsedArgs));
      const sourceId = `src-${r.sources.length + 1}`;
      r.sources.push({
        id: sourceId,
        kind: "lookup",
        lookup: name,
        args: parsedArgs,
        content: result,
      });
      return { sourceId, result };
    },
    async offer(runId, sent) {
      calls.push("offer");
      const r = open(runId);
      const parsed = offerInputSchema.safeParse(sent);
      if (!parsed.success) throw new RunError("invalid_offer", parsed.error.message);
      const offer = parsed.data;
      for (const { id, text } of offer.supplied) {
        r.sources.push({ id, kind: "supplied", content: text });
      }
      r.draft = mergeOffer(r.draft, { values: offer.values, citations: offer.citations });
      const validation = validate(contract, r.draft, {
        input: r.input,
        startedAt: "2026-03-01T09:00:00Z",
        sources: r.sources,
      });
      r.offerSeq += 1;
      r.last = {
        offerSeq: r.offerSeq,
        outcome: validation.outcome,
        complete: validation.missing.length === 0,
        findings: validation.findings.map(recordFinding),
        missing: [...validation.missing],
      };
      return r.last;
    },
    async submit(runId, mode) {
      calls.push(`submit ${mode}`);
      const r = open(runId);
      const last = r.last ?? { findings: [], missing: Object.keys(contract.fields) };
      const route = routeOf(
        {
          outcome: "valid",
          findings: last.findings,
          missing: last.missing,
          unchecked: [],
          judged: [],
        },
        mode,
      );
      const reasons: Reason[] = [
        ...last.findings
          .filter((f) => f.severity === "blocker")
          .map((finding) => ({ kind: "blocker" as const, finding })),
        ...(mode === "complete" && last.missing.length > 0
          ? [{ kind: "missing" as const, fields: last.missing }]
          : []),
        ...last.findings
          .filter((f) => f.severity === "flag")
          .map((finding) => ({ kind: "flag" as const, finding })),
      ];
      let result: SubmitResult["result"] = route;
      if (route === "blocked") {
        r.blockedSubmits += 1;
        if (r.blockedSubmits >= limit && !neverSuspend) {
          reasons.push({ kind: "exhausted", blockedSubmits: r.blockedSubmits, limit });
          result = "review";
        }
      } else if (route === "settled" && rung === "assist") {
        reasons.push({ kind: "assist" });
        result = "review";
      }
      r.reasons = reasons;
      if (result !== "blocked") r.status = result;
      if (result === "settled") r.values = r.draft.values;
      return {
        result,
        reasons: reasons.map(explainReason),
        blockedSubmits: r.blockedSubmits,
        blockedSubmitLimit: limit,
        ...(r.values === undefined ? {} : { values: r.values }),
      };
    },
    async getRun(runId) {
      return view(runId, get(runId));
    },
  };
  return { api, runs, calls };
}

type ItemInput = z.output<typeof itemNote.input>;

/** An offer that passes every check, citing the item it looks up. */
async function goodOffer({ input, lookup }: FulfillContext<ItemInput>): Promise<OfferInput> {
  const { sourceId } = await lookup("find_item", { id: input.itemId });
  return {
    values: {
      label: `Item ${input.itemId}`,
      cents: 1200,
      note: `Item ${input.itemId} is in stock.`,
    },
    citations: {
      label: [{ source: sourceId, at: "label" }],
      cents: [{ source: sourceId, at: "cents" }],
      note: [{ source: sourceId }],
    },
  };
}

/** Complete and cited, but the note doesn't name the item: a blocker. */
const badNote: ScriptStep<ItemInput> = async (context) => {
  const offer = await goodOffer(context);
  return { ...offer, values: { ...offer.values, note: "In stock." } };
};

const input = { itemId: "item-001" };

describe("run", () => {
  it("settles a clean offer at a rung where clean runs settle", async () => {
    const { api, runs, calls } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    const outcome = await run(itemNote, input, fulfiller, { api, label: "nightly" });

    expect(outcome.submit.result).toBe("settled");
    expect(outcome.submit.values).toEqual({
      label: "Item item-001",
      cents: 1200,
      note: "Item item-001 is in stock.",
    });
    expect(outcome.attempts).toHaveLength(1);
    expect(calls).toEqual(["startRun", "lookup find_item", "offer", "submit complete"]);
    expect(runs.get(outcome.runId)?.options).toEqual({
      fulfiller: fulfiller.identity,
      label: "nightly",
    });
  });

  it("leaves the label out when none is given", async () => {
    const { api, runs } = fakeApi(itemNote);
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [goodOffer] }), { api });
    expect(runs.get(outcome.runId)?.options).not.toHaveProperty("label");
  });

  it("starts a swap's run as a swap, keeping the flag out of its identity", async () => {
    const { api, runs } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    const outcome = await run(itemNote, input, fulfiller, { api, swap: true });
    expect(runs.get(outcome.runId)?.options).toEqual({
      fulfiller: { ...fulfiller.identity, swap: true },
    });
    expect(fulfiller.identity).not.toHaveProperty("swap");
  });

  it("starts a run that isn't a swap without the flag", async () => {
    const { api, runs } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    const outcome = await run(itemNote, input, fulfiller, { api, swap: false });
    expect(runs.get(outcome.runId)?.options?.fulfiller).not.toHaveProperty("swap");
  });

  it("sends a clean run to review at assist, where every run waits for a person", async () => {
    const { api } = fakeApi(itemNote, { rung: "assist" });
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [goodOffer] }), { api });
    expect(outcome.submit.result).toBe("review");
    expect(outcome.submit.reasons).toEqual([explainReason({ kind: "assist" })]);
    expect(outcome.attempts).toHaveLength(1);
  });

  it("sends a flagged run to review without another attempt", async () => {
    const { api } = fakeApi(itemNote);
    const long: ScriptStep<ItemInput> = async (context) => {
      const offer = await goodOffer(context);
      return {
        ...offer,
        values: { ...offer.values, note: `Item item-001 ${"is fine ".repeat(6)}` },
      };
    };
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [long] }), { api });
    expect(outcome.submit.result).toBe("review");
    expect(outcome.submit.reasons.map((r) => r.kind)).toEqual(["flag"]);
  });

  it("feeds a blocked submit's findings back, then settles", async () => {
    const { api, calls } = fakeApi(itemNote);
    const seen: FulfillContext<ItemInput>[] = [];
    const fix: ScriptStep<ItemInput> = (context) => {
      seen.push(context);
      // Offers add up, so the retry sends only the field the blocker named. A new value drops
      // the old one's citations, so it cites again what the first attempt cited.
      const previous = context.previous;
      const blocked = previous?.offerResult.findings.find((f) => f.severity === "blocker");
      if (blocked?.path[0] !== "note") return { values: {} };
      return {
        values: { note: "Item item-001, in stock." },
        citations: { note: previous?.offer.citations.note ?? [] },
      };
    };
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [badNote, fix] }), {
      api,
    });

    expect(outcome.submit.result).toBe("settled");
    expect(outcome.attempts.map((a) => a.submit.result)).toEqual(["blocked", "settled"]);
    expect(calls).toEqual([
      "startRun",
      "lookup find_item",
      "offer",
      "submit complete",
      "offer",
      "submit complete",
    ]);
    const [second] = seen;
    expect(second?.attempt).toBe(2);
    expect(second?.previous?.number).toBe(1);
    expect(second?.previous?.submit.reasons).toEqual([
      explainReason({
        kind: "blocker",
        finding: {
          checkId: "note_names_label",
          checkKind: "contract",
          severity: "blocker",
          path: ["note"],
          message: "Name the item.",
        },
      }),
    ]);
  });

  it("stops when the blocked-submit limit suspends the run for exhaustion", async () => {
    const { api, calls } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [badNote, badNote, badNote] });
    const outcome = await run(itemNote, input, fulfiller, { api });

    expect(outcome.submit.result).toBe("review");
    expect(outcome.submit.reasons).toContainEqual(
      explainReason({ kind: "exhausted", blockedSubmits: 3, limit: 3 }),
    );
    expect(outcome.attempts.map((a) => a.submit.result)).toEqual(["blocked", "blocked", "review"]);
    expect(calls.filter((c) => c === "submit complete")).toHaveLength(3);
    expect((await api.getRun(outcome.runId)).status).toBe("review");
  });

  it("follows the contract's own limit", async () => {
    const { api } = fakeApi(itemNote, { limit: 1 });
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [badNote] }), { api });
    expect(outcome.submit.reasons).toContainEqual(
      explainReason({ kind: "exhausted", blockedSubmits: 1, limit: 1 }),
    );
  });

  it("gives the fulfiller the parsed input, its config, the started run and the attempt", async () => {
    const { api } = fakeApi(itemNote);
    const seen: FulfillContext<ItemInput, { model: string }>[] = [];
    const fulfiller = defineFulfiller({
      name: "recorder",
      version: 1,
      source: import.meta.url,
      config: { model: "model-a" },
      fulfill: async (context: FulfillContext<ItemInput, { model: string }>) => {
        seen.push(context);
        return goodOffer(context);
      },
    });
    const outcome = await run(itemNote, input, fulfiller, { api });
    const [context] = seen;
    expect(context?.input).toEqual({ itemId: "item-001", locale: "en" });
    expect(context?.config).toEqual({ model: "model-a" });
    expect(context?.run.runId).toBe(outcome.runId);
    expect(context?.run.blockedSubmitLimit).toBe(3);
    expect(context?.attempt).toBe(1);
    expect(context?.previous).toBeUndefined();
  });

  it("records every lookup the fulfiller makes as a source of the run", async () => {
    const { api, runs } = fakeApi(itemNote);
    const twice: ScriptStep<ItemInput> = async (context) => {
      await context.lookup("find_item", { id: "item-002" });
      return goodOffer(context);
    };
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [twice] }), { api });
    expect(runs.get(outcome.runId)?.sources.map((s) => s.id)).toEqual(["src-1", "src-2"]);
  });
});

describe("run on a contract with a judgment", () => {
  const friendlyNote = defineContract({
    ...itemNote,
    name: "friendly_note",
    judgment: {
      model: { provider: "synthetic", id: "judge-1" },
      questions: {
        friendly: {
          ask: "Does the note read friendly?",
          covers: ["note"],
          answer: z.boolean(),
          revise: true,
        },
      },
      judge: (answers: { friendly: boolean }) =>
        answers.friendly
          ? []
          : [
              {
                severity: "flag" as const,
                questions: ["friendly" as const],
                path: "note",
                message: "Reads unfriendly.",
              },
            ],
    },
  });

  /** The real loop at auto, judging by the note's wording, so a revision can change the answer. */
  async function judgedLoop(population: string) {
    const ledger = new MemoryLedger();
    const content = { runs: 30 };
    await ledger.decide({
      type: "decided",
      population,
      at: "2026-02-01T08:00:00Z",
      by: { kind: "person", name: "reviewer-one" },
      action: "promote",
      from: "assist",
      to: "auto",
      reason: "The synthetic case says so.",
      case: { hash: hashJson(content), content },
    });
    let ticks = 0;
    const api = createLoop({
      ledger,
      contracts: [friendlyNote],
      now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
      newRunId: () => "run-001",
      judgment: async (request) => ({
        ok: true,
        answers: { friendly: String(request.values.note).includes("Thanks") },
        cached: false,
        costUsd: 0,
      }),
    });
    return { api, ledger };
  }

  it("feeds a revise finding back like a blocker, and the revised run goes to a person", async () => {
    const seen: FulfillContext<ItemInput>[] = [];
    const revise: ScriptStep<ItemInput> = (context) => {
      seen.push(context);
      const previous = context.previous;
      const flagged = previous?.submit.reasons.find((r) => r.kind === "revise");
      if (flagged?.kind !== "revise" || flagged.finding.path[0] !== "note") return { values: {} };
      return {
        values: { note: "Thanks, Item item-001 is in stock." },
        citations: { note: previous?.offer.citations.note ?? [] },
      };
    };
    const fulfiller = scriptedFulfiller({ steps: [goodOffer, revise] });
    const { api, ledger } = await judgedLoop(
      populationKey({ contract: friendlyNote, fulfiller: fulfiller.identity }),
    );
    const outcome = await run(friendlyNote, input, fulfiller, { api });

    expect(outcome.attempts.map((a) => a.submit.result)).toEqual(["blocked", "review"]);
    expect(seen[0]?.previous?.submit.reasons).toEqual([
      expect.objectContaining({
        kind: "revise",
        finding: expect.objectContaining({ checkId: "judgment", questions: ["friendly"] }),
      }),
    ]);
    // At auto and clean, but it revised: a person sees it before it settles.
    expect(outcome.submit.reasons.map((r) => r.kind)).toEqual(["revised"]);
    const events = await ledger.events(outcome.runId);
    expect(events.filter((e) => e.type === "settled")).toEqual([]);
    expect(events.filter((e) => e.type === "judged")).toHaveLength(2);
  });
});

describe("run when something fails", () => {
  it("lets the loop's own error through when the run can't start", async () => {
    const { api } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    const bad = { itemId: 7 } as unknown as typeof input;
    await expect(run(itemNote, bad, fulfiller, { api })).rejects.toMatchObject({
      name: "RunError",
      code: "invalid_input",
    });
  });

  it("lets the loop refuse a swap that hasn't qualified, before any run starts", async () => {
    const ledger = new MemoryLedger();
    const api = createLoop({
      ledger,
      contracts: [itemNote],
      now: () => "2026-03-01T09:00:00Z",
      newRunId: () => "run-001",
    });
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    await expect(run(itemNote, input, fulfiller, { api, swap: true })).rejects.toMatchObject({
      name: "RunError",
      code: "unqualified",
    });
    expect(await ledger.runs()).toEqual([]);
  });

  it("ends the attempt on a fulfiller that throws, and leaves the run open", async () => {
    const { api, calls } = fakeApi(itemNote);
    const boom = new Error("the fulfiller gave up");
    const fulfiller = scriptedFulfiller({
      steps: [
        badNote,
        () => {
          throw boom;
        },
      ],
    });
    const error = await run(itemNote, input, fulfiller, { api }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RunAttemptError);
    expect(error).toMatchObject({ runId: "run-001", attempt: 2, cause: boom });
    expect((error as Error).message).toMatch(/run-001.*attempt 2.*left open.*gave up/);
    expect(calls.at(-1)).toBe("submit complete");
    expect((await api.getRun("run-001")).status).toBe("open");
  });

  it("offers what a fulfiller returns as it is, so the loop refuses what isn't an offer", async () => {
    const { api, calls } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [{ label: "Item item-001" } as never] });
    const error = await run(itemNote, input, fulfiller, { api }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunAttemptError);
    expect((error as RunAttemptError).cause).toMatchObject({ code: "invalid_offer" });
    expect(calls).toEqual(["startRun", "offer"]);
  });

  it("ends the attempt when a scripted fulfiller runs out of steps", async () => {
    const { api } = fakeApi(itemNote, { limit: 5 });
    const fulfiller = scriptedFulfiller({ steps: [badNote] });
    const error = await run(itemNote, input, fulfiller, { api }).catch((e: unknown) => e);
    expect(error).toMatchObject({ attempt: 2 });
    expect((error as Error).message).toMatch(/1 steps, none for attempt 2/);
  });

  it("passes on the loop's error from an offer or a lookup, with the run it left open", async () => {
    const { api } = fakeApi(itemNote);
    const unknown: ScriptStep<ItemInput> = async ({ lookup }) => {
      await lookup("find_everything", {});
      return { values: {} };
    };
    const error = await run(itemNote, input, scriptedFulfiller({ steps: [unknown] }), {
      api,
    }).catch((e: unknown) => e);
    expect(error).toMatchObject({ runId: "run-001", attempt: 1 });
    expect((error as RunAttemptError).cause).toMatchObject({ code: "unknown_lookup" });
  });

  it("refuses a lookup left running after its attempt ended", async () => {
    const { api, runs } = fakeApi(itemNote);
    let late: FulfillContext<ItemInput>["lookup"] | undefined;
    const keep: ScriptStep<ItemInput> = (context) => {
      late = context.lookup;
      return goodOffer(context);
    };
    const outcome = await run(itemNote, input, scriptedFulfiller({ steps: [keep] }), { api });
    await expect(late?.("find_item", { id: "item-003" })).rejects.toThrow(/after its attempt/);
    expect(runs.get(outcome.runId)?.sources).toHaveLength(1);
  });

  it("stops rather than retry forever when the loop never suspends the run", async () => {
    const { api } = fakeApi(itemNote, { neverSuspend: true });
    const fulfiller = scriptedFulfiller({ steps: [badNote, badNote, badNote, badNote] });
    const error = await run(itemNote, input, fulfiller, { api }).catch((e: unknown) => e);
    expect(error).toMatchObject({ attempt: 3 });
    expect((error as Error).message).toMatch(/3 of 3 blocked submits/);
  });

  it("refuses a fulfiller or a contract that wasn't made by its define function", async () => {
    const { api, calls } = fakeApi(itemNote);
    const fulfiller = scriptedFulfiller({ steps: [goodOffer] });
    await expect(run(itemNote, input, { ...fulfiller }, { api })).rejects.toThrow(
      /defineFulfiller/,
    );
    await expect(run({ ...itemNote }, input, fulfiller, { api })).rejects.toThrow(/defineContract/);
    expect(calls).toEqual([]);
  });
});

describe("scriptedFulfiller", () => {
  it("is a fulfiller named scripted, version 1, unless told otherwise", () => {
    const fulfiller = scriptedFulfiller({ steps: [{ values: {} }] });
    expect(fulfiller.identity).toMatchObject({ name: "scripted", version: 1 });
    const named = scriptedFulfiller({ steps: [{ values: {} }], name: "replay", version: 4 });
    expect(named.identity).toMatchObject({ name: "replay", version: 4 });
  });

  it("hashes its script, so two scripts are two populations", () => {
    const a = scriptedFulfiller({ steps: [{ values: { note: "a" } }] });
    const b = scriptedFulfiller({ steps: [{ values: { note: "b" } }] });
    const again = scriptedFulfiller({ steps: [{ values: { note: "a" } }] });
    expect(a.configHash).not.toBe(b.configHash);
    expect(a.configHash).toBe(again.configHash);
    expect(scriptedFulfiller({ steps: [goodOffer] }).config).toEqual({
      steps: [goodOffer.toString()],
    });
    const twice = (offer: { values: Record<string, string> }) => () => offer;
    const computedA = scriptedFulfiller({ steps: [() => ({ values: { note: "a" } })] });
    const computedB = scriptedFulfiller({ steps: [() => ({ values: { note: "b" } })] });
    expect(computedA.configHash).not.toBe(computedB.configHash);
    // The closure isn't hashed: the same source reading different values is one population.
    expect(scriptedFulfiller({ steps: [twice({ values: { note: "a" } })] }).configHash).toBe(
      scriptedFulfiller({ steps: [twice({ values: { note: "b" } })] }).configHash,
    );
  });

  it("takes a config in place of its script", () => {
    const fulfiller = scriptedFulfiller({ steps: [goodOffer], config: { fixture: "fixture-01" } });
    expect(fulfiller.config).toEqual({ fixture: "fixture-01" });
  });
});

describe("run's types", () => {
  it("accept a fulfiller for any input, and refuse one for another contract's input", async () => {
    const { api } = fakeApi(itemNote);
    const empty = { values: {} };
    const any = scriptedFulfiller({ steps: [empty, empty, empty] });
    expect((await run(itemNote, input, any, { api })).submit.result).toBe("review");
    const other = defineFulfiller({
      name: "other",
      version: 1,
      source: import.meta.url,
      config: {},
      fulfill: ({ input: given }: { input: { orderId: number } }) => ({
        values: { note: String(given.orderId) },
      }),
    });
    // @ts-expect-error: the fulfiller expects another contract's input
    await run(itemNote, input, other, { api }).catch(() => undefined);
  });
});
