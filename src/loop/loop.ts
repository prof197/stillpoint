import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type AnyContract,
  dependenciesOf,
  describeField,
  hashJson,
  type JudgmentRequest,
  judgmentRequest,
  type RunContext,
  type Source,
  STILLPOINT_VERSION,
  type Validation,
} from "../contract/index.ts";
import {
  type Actor,
  type Draft,
  type LedgerEvent,
  type LedgerEventOf,
  parseReplayPopulation,
  populationKey,
  qualifies,
  type Reason,
  type Reviewer,
  recordFinding,
  type StoredEventOf,
  type StoredFinding,
  type UpstreamLink,
} from "../ledger/index.ts";
import { agentViewHash } from "../schema/index.ts";
import { coverage, validate } from "../validate/index.ts";
import {
  approveInputSchema,
  approveRestInputSchema,
  type ChainWait,
  correctInputSchema,
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  DEFAULT_IDLE_LIMIT_HOURS,
  DEFAULT_SPOT_CHECK_EVERY,
  type LookupCallResult,
  type LoopOptions,
  type OfferResult,
  offerInputSchema,
  type ReviewApi,
  type ReviewResult,
  type RunApi,
  type RunDetail,
  RunError,
  type RunErrorCode,
  type RunView,
  rejectInputSchema,
  type reviewerInputSchema,
  type StartedRun,
  type SubmitResult,
  submitModeSchema,
} from "./api.ts";
import {
  allDownstreamOf,
  chainOf,
  changedFields,
  downstreamOf,
  fillInput,
  isOut,
  isReady,
  readValues,
  type Standing,
  standingOf,
} from "./chain.ts";
import { EMPTY_DRAFT, mergeOffer } from "./merge.ts";
import { explainReason } from "./reasons.ts";
import { decideSubmit, isCleanSubmitAtAuto, type SubmitJudgment } from "./rules.ts";
import {
  currentValidation,
  foldRun,
  isStale,
  judgedSources,
  latestOffer,
  type RunState,
  upstreamSource,
} from "./state.ts";
import { resolveUpstream } from "./upstream.ts";

const json = z.json();
type Json = z.output<typeof json>;
type RecordedValidation = LedgerEventOf<"offer_made">["validation"];
type Start = StoredEventOf<"run_started">;

const AGENT: Actor = { kind: "agent" };

type JudgedResult = Pick<StoredEventOf<"judged">, "result" | "costUsd">;

const costSchema = z.number().nonnegative();

/** A judgment source is the developer's code, so its reply is held to its type before it's kept. */
const judgmentReplySchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    answers: z.record(z.string(), json),
    cached: z.boolean(),
    costUsd: costSchema,
  }),
  z.object({ ok: z.literal(false), error: z.string(), costUsd: costSchema }),
]);

function failed(error: string, costUsd: number): JudgedResult {
  // The ledger keeps no empty error, and a source that said nothing useful still failed.
  const message = error.trim() === "" ? "The judgment source failed without saying why" : error;
  return { result: { ok: false, error: message }, costUsd };
}

/** A run of a chain as one call reads it: its state and where it stands toward settling. */
interface Member {
  readonly state: RunState;
  readonly standing: Standing;
}

// Every call that reads or changes more than one run of a chain takes this one key, after the
// run's own and, for a submit, its population's, so no two of them decide on the same chain at
// once.
const CHAINS = "chains";

/**
 * The loop: runs, lookups, offers, submits and reviews over one ledger. Every call reads the
 * run's history from the ledger, decides, and appends; ids and times come only from the options,
 * so the same calls over the same ledger record the same events.
 */
export function createLoop(options: LoopOptions): RunApi & ReviewApi {
  const { ledger } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const newRunId = options.newRunId ?? randomUUID;
  const contracts = contractsByName(options);
  // What each contract shows an agent doesn't change while the loop runs, so it's hashed once.
  const agentViews = new Map(
    [...contracts].map(([name, contract]) => [name, agentViewHash(contract)]),
  );
  const exclusive = perKeyQueue();
  const exclusivePopulation = perKeyQueue();
  const exclusiveChains = perKeyQueue();
  const chained = <T>(work: () => Promise<T>) => exclusiveChains(CHAINS, work);

  /**
   * The population's clean submits at auto so far, counted over all its runs whatever rung
   * they ran at, so a population demoted and promoted again goes on counting from its earlier
   * runs at auto rather than starting over. That keeps the count a fact of the submits alone,
   * with no reading of the decisions, and a promotion never pushes the next spot check back.
   */
  async function cleanSubmitsAtAuto(population: string): Promise<number> {
    let count = 0;
    for (const start of await ledger.runs({ population })) {
      for (const event of await ledger.events(start.runId)) {
        if (event.type === "submitted" && isCleanSubmitAtAuto(event)) count += 1;
      }
    }
    return count;
  }

  async function load(runId: string): Promise<RunState> {
    const state = foldRun(await ledger.events(runId));
    if (state === undefined) fail("unknown_run", `There is no run "${runId}"`);
    return state;
  }

  /** A run the agent may still work on, with the contract it started under. */
  async function loadOpen(runId: string): Promise<{ state: RunState; contract: AnyContract }> {
    const state = await load(runId);
    if (state.status !== "open") {
      fail("run_closed", `Run "${runId}" is ${state.status}; it takes no more lookups or offers`);
    }
    return { state, contract: contractOf(state) };
  }

  /** A run waiting for a person; only such a run can be approved, corrected or rejected. */
  async function loadInReview(runId: string, staleToo = false): Promise<RunState> {
    const state = await load(runId);
    // A refilled run went back to its agent, but a person may still correct or reject it.
    if (state.status !== "review" && !(staleToo && isStale(state))) {
      fail(
        "not_in_review",
        isStale(state)
          ? `Run "${runId}" went back to its agent after a correction upstream filled its input again; its stale draft can't be approved, but you can correct or reject it`
          : `Run "${runId}" is ${state.status}, not waiting for review`,
      );
    }
    return state;
  }

  function contractOf(state: RunState): AnyContract {
    const { name, version } = state.start.contract;
    const contract = contracts.get(name);
    // A run is judged only by the rules it started under; another version would judge it anew.
    if (contract?.version !== version) {
      fail("unknown_contract", `This loop doesn't host ${name} version ${version}`);
    }
    return contract;
  }

  /** Validates a draft against the run's input, its start and the sources recorded so far. */
  function judge(
    contract: AnyContract,
    state: RunState,
    draft: Draft,
    sources: readonly Source[] = state.sources,
    input: unknown = state.input,
  ): RecordedValidation {
    const run: RunContext = {
      input: contract.input.parse(input),
      startedAt: state.start.at,
      sources,
    };
    return recordValidation(validate(contract, draft, run));
  }

  /** Adds an offer to the draft, validates the result and records both. */
  function appendOffer(
    contract: AnyContract,
    state: RunState,
    by: Actor,
    sent: Draft,
    supplied: LedgerEventOf<"offer_made">["supplied"],
  ): Promise<StoredEventOf<"offer_made">> {
    const draft = mergeOffer(latestOffer(state)?.draft ?? EMPTY_DRAFT, sent);
    const sources: Source[] = [
      ...state.sources,
      ...supplied.map(({ sourceId, content }) => ({
        id: sourceId,
        kind: "supplied" as const,
        content,
      })),
    ];
    return ledger.append({
      type: "offer_made",
      runId: state.start.runId,
      at: now(),
      by,
      sent,
      supplied,
      draft,
      validation: judge(contract, state, draft, sources),
    }) as Promise<StoredEventOf<"offer_made">>;
  }

  /** Settles a run on an offer a reviewer approved or corrected. */
  async function settleByReview(
    state: RunState,
    person: Reviewer,
    offer: StoredEventOf<"offer_made">,
    reviewedSeq: number,
  ): Promise<void> {
    await ledger.append({
      type: "settled",
      runId: state.start.runId,
      at: now(),
      by: person,
      offerSeq: offer.seq,
      values: offer.draft.values,
      via: { type: "reviewed", seq: reviewedSeq },
    });
  }

  /** The runs of a run's chain, this one included, each as it stands, in the order they started. */
  async function membersOf(starts: readonly Start[], runId: string): Promise<Member[]> {
    const members: Member[] = [];
    for (const id of chainOf(starts, runId)) {
      const state = await load(id);
      members.push({ state, standing: standingOf(state) });
    }
    return members;
  }

  /**
   * Settles a chain's unsettled runs together, in one append, when each has what it needs: a
   * person's decision covering its latest draft with nothing standing, or a clean submit at auto
   * held only for the chain. A run settles on its latest offer, through its decision or that
   * submit. Rejected runs are left out. Returns whether it settled.
   */
  async function settleChain(members: readonly Member[]): Promise<boolean> {
    const active = members.filter((member) => !isOut(member.standing));
    if (active.length === 0 || !active.every((member) => isReady(member.standing))) return false;
    const at = now();
    const ids = active.map((member) => member.state.start.runId);
    const events: LedgerEvent[] = active.map(({ state, standing }) => {
      const offer = latestOffer(state);
      if (offer === undefined) throw new Error(`Run ${state.start.runId} is ready with no offer`);
      const via =
        standing.kind === "decided"
          ? { by: standing.review.by, via: { type: "reviewed" as const, seq: standing.review.seq } }
          : standing.kind === "held"
            ? { by: AGENT, via: { type: "submitted" as const, seq: standing.submit.seq } }
            : undefined;
      if (via === undefined) throw new Error(`Run ${state.start.runId} isn't ready`);
      return {
        type: "settled",
        runId: state.start.runId,
        at,
        ...via,
        offerSeq: offer.seq,
        values: offer.draft.values,
        ...(ids.length > 1 ? { chain: ids } : {}),
      };
    });
    await ledger.appendAll(events);
    return true;
  }

  /** What a chain still waits on, each run not ready to settle with it. */
  function waitsOf(members: readonly Member[]): ChainWait[] {
    return members.flatMap(({ state, standing }): ChainWait[] => {
      const runId = state.start.runId;
      switch (standing.kind) {
        case "agent":
          return [
            {
              runId,
              on: "agent",
              message: standing.stale
                ? `${runId} went back to its agent for a new offer after a correction upstream filled its input again; the chain waits for its submit, or for a person to correct it directly.`
                : `${runId} is open: the chain waits for its agent to submit.`,
            },
          ];
        case "person":
          return [{ runId, on: "decision", message: `${runId} waits for a person's decision.` }];
        case "blocker":
          return [
            {
              runId,
              on: "blocker",
              message: `${runId} has a correction with a blocker or a gap standing: correct it again, or with an override.`,
            },
          ];
        default:
          return [];
      }
    });
  }

  /**
   * The refills a change to an upstream run's values makes: for each run downstream of it in
   * its chain, unsettled and not rejected, whose link reads a field that changed, the links with
   * the new values, the whole input filled again, and its latest offer judged again under it.
   * Each is checked before anything is appended, so a value that can't fill a downstream run's
   * input refuses the review that would have made it.
   */
  async function refillsFrom(
    starts: readonly Start[],
    upstreamId: string,
    values: Readonly<Record<string, unknown>>,
    offerSeq: number,
    by: Reviewer,
  ): Promise<LedgerEventOf<"upstream_changed">[]> {
    const refills: LedgerEventOf<"upstream_changed">[] = [];
    for (const start of downstreamOf(starts, upstreamId)) {
      const state = await load(start.runId);
      if (state.status === "settled" || state.status === "rejected") continue;
      const links = state.upstream.map((link): UpstreamLink => {
        if (link.runId !== upstreamId || changedFields(link, values).length === 0) return link;
        const read = readValues(values, Object.keys(link.values)) as UpstreamLink["values"];
        return { ...link, offerSeq, values: read };
      });
      if (links.every((link, i) => link === state.upstream[i])) continue;
      const contract = contracts.get(state.start.contract.name);
      if (contract?.version !== state.start.contract.version) {
        fail(
          "invalid_review",
          `Run "${start.runId}" reads the values this changes, so it must be filled again, and this loop doesn't host its contract, ${state.start.contract.name} version ${state.start.contract.version}`,
        );
      }
      const keys = dependenciesOf(contract);
      const own = Object.fromEntries(
        Object.entries(state.input as Record<string, unknown>).filter(
          ([key]) => !keys.some((dependency) => dependency.key === key),
        ),
      );
      const input = fillInput(own, links, (key) =>
        keys.some((dependency) => dependency.key === key && dependency.many),
      );
      const parsed = contract.input.safeParse(input);
      if (!parsed.success) {
        fail(
          "invalid_review",
          `These values can't fill downstream run "${start.runId}"'s input: ${z.prettifyError(parsed.error)}`,
        );
      }
      const sources = [...links.map(upstreamSource), ...state.sources.slice(state.upstream.length)];
      const offer = latestOffer(state);
      refills.push({
        type: "upstream_changed",
        runId: start.runId,
        at: now(),
        by,
        upstream: links,
        input: input as Json,
        ...(offer === undefined
          ? {}
          : {
              revalidated: {
                offerSeq: offer.seq,
                validation: judge(contract, state, offer.draft, sources, input),
              },
            }),
      });
    }
    return refills;
  }

  /**
   * The judgment of the offer a submit judges, when the contract has one and the offer's draft
   * is complete with nothing blocking it. The answers are recorded in a judged event before the
   * judge reads them, so replay reads the same answers and calls nothing. A run asks once per
   * request key: a submit after a blocked one, on work the judged fields didn't change, reads
   * the answers already recorded. A failed call is recorded too, and asked again next time.
   */
  async function judgeAtSubmit(
    contract: AnyContract,
    state: RunState,
    offer: StoredEventOf<"offer_made">,
  ): Promise<{
    readonly judgment: SubmitJudgment;
    readonly recorded?: { readonly judgedSeq: number; readonly findings: StoredFinding[] };
  }> {
    const judgment = contract.judgment;
    const { findings, missing } = currentValidation(state, offer);
    const blocked = findings.some((finding) => finding.severity === "blocker");
    if (judgment === undefined || missing.length > 0 || blocked) return { judgment: undefined };
    // The sources the offer stands validated against, so a lookup made since can't change what
    // the model is shown or what the checks read beside the answers.
    const sources = judgedSources(state, offer);
    const request = judgmentRequest(contract, offer.draft, { sources });
    const earlier = state.events.findLast(
      (event): event is StoredEventOf<"judged"> =>
        event.type === "judged" && event.key === request.key && event.result.ok,
    );
    const judged =
      earlier ??
      ((await ledger.append({
        type: "judged",
        runId: state.start.runId,
        at: now(),
        by: { kind: "automated", name: `${judgment.model.provider}/${judgment.model.id}` },
        offerSeq: offer.seq,
        model: { provider: judgment.model.provider, id: judgment.model.id },
        key: request.key,
        ...(await ask(request)),
      })) as StoredEventOf<"judged">);
    if (!judged.result.ok) return { judgment: { ok: false, error: judged.result.error } };
    const run: RunContext = {
      input: contract.input.parse(state.input),
      startedAt: state.start.at,
      sources,
      answers: judged.result.answers,
    };
    // Validated whole again so the judgment stage gets exactly what validation gives it; only
    // its findings are new, since the rest were recorded with the offer.
    const judgedFindings = recordValidation(validate(contract, offer.draft, run)).findings.filter(
      (finding) => finding.checkKind === "judgment",
    );
    return {
      judgment: { ok: true, findings: judgedFindings },
      recorded: { judgedSeq: judged.seq, findings: judgedFindings },
    };
  }

  /** Puts a request to the judgment source; anything but a well-formed reply is an error. */
  async function ask(request: JudgmentRequest): Promise<JudgedResult> {
    const source = options.judgment;
    // createLoop refuses a judged contract without a source, so this is only for the types.
    if (source === undefined) return failed("The loop has no judgment source", 0);
    let reply: unknown;
    try {
      reply = await source(request);
    } catch (error) {
      return failed(error instanceof Error ? error.message : String(error), 0);
    }
    const parsed = judgmentReplySchema.safeParse(reply);
    if (!parsed.success) {
      const cost = costSchema.safeParse((reply as { costUsd?: unknown } | null)?.costUsd);
      return failed(
        `The judgment source's reply didn't parse: ${z.prettifyError(parsed.error)}`,
        cost.success ? cost.data : 0,
      );
    }
    const data = parsed.data;
    if (!data.ok) return failed(data.error, data.costUsd);
    return {
      result: { ok: true, answers: data.answers, cached: data.cached },
      costUsd: data.costUsd,
    };
  }

  /** A run's view, with its chain and what the chain waits on read from the ledger. */
  async function viewOf(state: RunState, starts?: readonly Start[]): Promise<RunView> {
    const all = starts ?? (await ledger.runs());
    const ids = chainOf(all, state.start.runId);
    if (ids.length < 2) return runView(state);
    const members = await membersOf(all, state.start.runId);
    const unsettled = members.filter((member) => !isOut(member.standing));
    const waits = unsettled.length > 0 ? waitsOf(unsettled) : [];
    return {
      ...runView(state),
      chain: ids,
      ...(waits.length > 0 ? { chainWaits: waits } : {}),
    };
  }

  /**
   * After a review recorded its decisions: settles the chain if it's ready, and says what the
   * reviewed run now is and what the chain still waits on.
   */
  async function afterChainReview(
    runId: string,
    starts: readonly Start[],
    stood: { readonly blockers: StoredFinding[]; readonly missing: string[] },
  ): Promise<ReviewResult> {
    const members = await membersOf(starts, runId);
    if (await settleChain(members)) {
      const state = await load(runId);
      return {
        status: state.status,
        ...(state.settled === undefined ? {} : { values: state.settled.values }),
        ...stood,
      };
    }
    const state = await load(runId);
    const waits = waitsOf(members.filter((member) => !isOut(member.standing)));
    return { status: state.status, ...stood, ...(waits.length > 0 ? { chainWaits: waits } : {}) };
  }

  /** The runs of a chain, other than this one, still to settle with it. */
  function othersActive(members: readonly Member[], runId: string): Member[] {
    return members.filter(
      (member) => member.state.start.runId !== runId && !isOut(member.standing),
    );
  }

  return {
    async startRun(name, input, runOptions = {}): Promise<StartedRun> {
      const contract = contracts.get(name);
      if (contract === undefined) fail("unknown_contract", `This loop hosts no contract "${name}"`);
      const dependent = dependenciesOf(contract).length > 0 || runOptions.upstream !== undefined;
      // A run named as upstream can't change while one that reads it is starting.
      const run = () => start(contract, input, runOptions);
      return dependent ? chained(run) : run();
    },

    lookup(runId, name, args): Promise<LookupCallResult> {
      return exclusive(runId, async () => {
        const { state, contract } = await loadOpen(runId);
        const declared = contract.lookups.find((l) => l.name === name);
        if (declared === undefined) {
          fail("unknown_lookup", `${contract.name} has no lookup "${name}"`);
        }
        const rawArgs = json.safeParse(args);
        const event = {
          type: "lookup_called" as const,
          runId,
          at: now(),
          by: AGENT,
          lookup: name,
          args: rawArgs.success ? rawArgs.data : null,
        };
        // A call with bad arguments never reaches the lookup, but it's still something the agent
        // did, recorded with its error like a failed call, and never citable.
        const parsedArgs = rawArgs.success ? declared.input.safeParse(rawArgs.data) : undefined;
        if (parsedArgs === undefined || !parsedArgs.success) {
          const error =
            parsedArgs === undefined
              ? "The arguments must be JSON"
              : z.prettifyError(parsedArgs.error);
          await ledger.append({ ...event, result: { ok: false, error } });
          fail("invalid_args", error);
        }

        const called = await callLookup(declared, parsedArgs.data);
        if (!called.ok) {
          await ledger.append({ ...event, result: { ok: false, error: called.error } });
          fail("lookup_failed", `Lookup "${name}" failed: ${called.error}`);
        }
        const sourceId = nextSourceId(state.sources, name);
        await ledger.append({
          ...event,
          result: {
            ok: true,
            sourceId,
            content: called.content,
            contentHash: hashJson(called.content),
          },
        });
        return { sourceId, result: called.content };
      });
    },

    offer(runId, offer): Promise<OfferResult> {
      // Under the chains' key too, so a refill can't change the input this offer is judged on
      // between reading it and recording the offer.
      return exclusive(runId, () =>
        chained(async () => {
          const { state, contract } = await loadOpen(runId);
          // An offer refused before it's judged is recorded with its error, so a refusal leaves
          // the same record whichever way the offer came: the tools or the run wrapper.
          const refuse = async (error: string): Promise<never> => {
            const raw = json.safeParse(offer);
            const sent = raw.success ? raw.data : null;
            await ledger.append({
              type: "offer_refused",
              runId,
              at: now(),
              by: AGENT,
              sent,
              error,
            });
            fail("invalid_offer", error);
          };
          const parsed = offerInputSchema.safeParse(offer);
          if (!parsed.success) return refuse(z.prettifyError(parsed.error));
          const taken = new Set(state.sources.map((source) => source.id));
          for (const { id } of parsed.data.supplied) {
            if (taken.has(id)) {
              return refuse(`Source id "${id}" is taken; supply the text under a new id`);
            }
            taken.add(id);
          }
          const stored = await appendOffer(
            contract,
            state,
            AGENT,
            { values: parsed.data.values, citations: parsed.data.citations },
            parsed.data.supplied.map(({ id, text }) => ({
              sourceId: id,
              content: text,
              contentHash: hashJson(text),
            })),
          );
          return offerResult(stored);
        }),
      );
    },

    submit(runId, mode): Promise<SubmitResult> {
      return exclusive(runId, async () => {
        const parsedMode = submitModeSchema.safeParse(mode);
        if (!parsedMode.success)
          fail("invalid_mode", `Submit "complete" or "as_is", not ${String(mode)}`);
        const opened = await loadOpen(runId);
        const { contract } = opened;
        const { population } = opened.state.start;
        // Judged under the run's lock but before the population's, so a slow model holds up
        // only its own run, never the other runs of its population.
        const first = latestOffer(opened.state);
        let judged: Awaited<ReturnType<typeof judgeAtSubmit>> =
          first === undefined
            ? { judgment: undefined }
            : await judgeAtSubmit(contract, opened.state, first);
        // Whether a clean run is the population's Nth hangs on the submits of its other runs,
        // so this run's lock isn't enough: two runs of one population submitting at once would
        // both count the same earlier submits, and either both be spot checked or, worse, both
        // settle and skip the Nth. Submits of one population therefore take turns, from reading
        // the count to appending the result. That holds within one loop; two loops appending to
        // one ledger can still collide, since the ledger has no conditional append to stop it.
        return exclusivePopulation(population, () =>
          chained(async () => {
            // Only a refill from a review of another run can have changed this one meanwhile;
            // the draft then stands judged under the new input, so it's judged again.
            const state = await load(runId);
            const offer = latestOffer(state);
            if (state.refill?.seq !== opened.state.refill?.seq && offer !== undefined) {
              judged = await judgeAtSubmit(contract, state, offer);
            }
            const { judgment, recorded } = judged;
            // The draft's validation was recorded with its offer, or with a refill since; with no
            // offer yet, the empty draft is judged now, and is missing every field.
            const validation =
              offer === undefined
                ? judge(contract, state, EMPTY_DRAFT)
                : currentValidation(state, offer);
            const rung = await ledger.rungOf(population);
            const limit = state.start.blockedSubmitLimit;
            const decided = decideSubmit(validation, judgment, {
              mode: parsedMode.data,
              rung,
              blockedSubmits: state.blockedSubmits,
              limit,
              spotCheck: {
                // Runs recorded before the share was kept get the share they ran under.
                every: state.start.spotCheckEvery ?? DEFAULT_SPOT_CHECK_EVERY,
                cleanBefore: rung === "auto" ? await cleanSubmitsAtAuto(population) : 0,
              },
              revised: state.revised,
            });
            const { blockedSubmits } = decided;
            let { result, reasons } = decided;
            // A spot check of nothing would leave a person no offer to approve, so a clean empty
            // draft is refused whichever way the count falls.
            const clean =
              result === "settled" || reasons.some((reason) => reason.kind === "spot_check");
            if (clean && offer === undefined) {
              fail(
                "invalid_offer",
                `${contract.name} has no fields to fill; there's nothing to settle`,
              );
            }

            // A run in a chain settles only with the rest of it. A run sent back by a refill
            // that submits new values refills in turn the runs reading them, on behalf of the
            // person whose correction started it.
            let refills: LedgerEventOf<"upstream_changed">[] = [];
            let members: Member[] = [];
            let others: Member[] = [];
            const starts = result === "blocked" ? [] : await ledger.runs();
            if (result !== "blocked") {
              if (offer !== undefined && state.refill !== undefined) {
                refills = await refillsFrom(
                  starts,
                  runId,
                  offer.draft.values,
                  offer.seq,
                  state.refill.by,
                );
              }
              const refilled = new Set(refills.map((refill) => refill.runId));
              members = (await membersOf(starts, runId)).map(
                (member): Member =>
                  refilled.has(member.state.start.runId)
                    ? { ...member, standing: { kind: "agent", stale: true } }
                    : member,
              );
              others = othersActive(members, runId);
              const waiting = others.filter((member) => !isReady(member.standing));
              if (result === "settled" && waiting.length > 0) {
                result = "review";
                reasons = [{ kind: "chain", runs: waiting.map((m) => m.state.start.runId) }];
              }
            }

            const submitted = (await ledger.append({
              type: "submitted",
              runId,
              at: now(),
              by: AGENT,
              mode: parsedMode.data,
              ...(offer === undefined ? {} : { offerSeq: offer.seq }),
              result,
              reasons: [...reasons],
              ...(recorded === undefined ? {} : { judgment: recorded }),
            })) as StoredEventOf<"submitted">;
            if (refills.length > 0) await ledger.appendAll(refills);
            const outcome = {
              result,
              reasons: reasons.map(explainReason),
              blockedSubmits,
              blockedSubmitLimit: limit,
            };
            if (result !== "settled" || offer === undefined) return outcome;
            if (others.length === 0) {
              await ledger.append({
                type: "settled",
                runId,
                at: now(),
                by: AGENT,
                offerSeq: offer.seq,
                values: offer.draft.values,
                via: { type: "submitted", seq: submitted.seq },
              });
            } else {
              // This submit is what this run settles on, held for the chain only until now.
              const self = await load(runId);
              await settleChain(
                members.map(
                  (member): Member =>
                    member.state.start.runId === runId
                      ? { state: self, standing: { kind: "held", submit: submitted } }
                      : member,
                ),
              );
            }
            return { ...outcome, values: offer.draft.values };
          }),
        );
      });
    },

    async getRun(runId): Promise<RunView> {
      return viewOf(await load(runId));
    },

    async waiting(filter = {}): Promise<readonly RunView[]> {
      const starts = await ledger.runs();
      const views: RunView[] = [];
      for (const start of await ledger.runs(filter)) {
        // A replay is scored, never reviewed: its submit routes it nowhere a person acts on.
        if (parseReplayPopulation(start.population) !== undefined) continue;
        const state = foldRun(await ledger.events(start.runId));
        if (state !== undefined && (state.status === "review" || isStale(state))) {
          views.push(await viewOf(state, starts));
        }
      }
      return views;
    },

    async show(runId): Promise<RunDetail> {
      const state = await load(runId);
      const offer = latestOffer(state);
      return {
        view: await viewOf(state),
        draft: offer?.draft,
        offerSeq: offer?.seq,
        history: state.events,
      };
    },

    approve(runId, input): Promise<ReviewResult> {
      return exclusive(runId, () =>
        chained(async () => {
          const { by, offerSeq, verdicts, answers, unjudged } = parseReview(
            approveInputSchema,
            input,
          );
          const state = await loadInReview(runId);
          const offer = latestOffer(state);
          // An approval covers the draft the person saw; once a newer offer exists, it says
          // nothing about that one.
          if (offer?.seq !== offerSeq) {
            fail(
              "stale_approval",
              offer === undefined
                ? `Run "${runId}" has no offer to approve`
                : `Offer ${offerSeq} isn't the latest; offer ${offer.seq} is`,
            );
          }
          if (standingBlockers(currentValidation(state, offer)).stands) {
            fail(
              "blocked_draft",
              "An approval can't settle a draft with a blocker or a missing field; correct it, or correct it with an override",
            );
          }
          if (standingOf(state).kind === "decided") {
            fail(
              "invalid_review",
              `Run "${runId}" already has a decision on offer ${offerSeq}; it waits to settle with its chain`,
            );
          }
          const resolved = resolveVerdicts(verdicts, flagsOn(state, offer));
          // The contract is needed only to check answers against its questions, so a plain
          // approval reads the ledger alone.
          const answered = hasAnswers(answers)
            ? checkAnswers(contractOf(state), answers)
            : undefined;
          const person = reviewerOf(by);
          const starts = await ledger.runs();
          const others = othersActive(await membersOf(starts, runId), runId);
          const reviewed = await ledger.append({
            type: "reviewed",
            runId,
            at: now(),
            by: person,
            action: "approve",
            offerSeq,
            verdicts: resolved,
            ...(answered === undefined ? {} : { answers: answered }),
            changes: [],
            ...(unjudged === undefined ? {} : { unjudged }),
          });
          if (others.length > 0)
            return afterChainReview(runId, starts, { blockers: [], missing: [] });
          await settleByReview(state, person, offer, reviewed.seq);
          return { status: "settled", values: offer.draft.values, blockers: [], missing: [] };
        }),
      );
    },

    correct(runId, input): Promise<ReviewResult> {
      return exclusive(runId, () =>
        chained(async () => {
          const correction = parseReview(correctInputSchema, input);
          const state = await loadInReview(runId, true);
          const contract = contractOf(state);
          const before = latestOffer(state);
          const verdicts = resolveVerdicts(
            correction.verdicts,
            before === undefined ? [] : flagsOn(state, before),
          );
          const answered = hasAnswers(correction.answers)
            ? checkAnswers(contract, correction.answers)
            : undefined;
          for (const field of Object.keys(correction.notes)) {
            if (!Object.hasOwn(correction.values, field)) {
              fail("invalid_review", `A note on "${field}" needs a corrected value for it`);
            }
          }
          const person = reviewerOf(correction.by);
          const sent = { values: correction.values, citations: correction.citations };
          // The runs downstream that read a corrected value are filled again from it; each is
          // worked out first, so a value one can't take refuses the correction before any of it
          // is recorded.
          const starts = await ledger.runs();
          const merged = mergeOffer(before?.draft ?? EMPTY_DRAFT, sent).values;
          await refillsFrom(starts, runId, merged, state.events.length + 1, person);
          // The person's values are an offer like the agent's, so they are validated the same
          // way and the case records exactly what the person changed. Flags don't hold a
          // correction: the person reading them is the review a flag asks for. Nor does the
          // judgment run: a person's values are their own judgment, and a model's answers can't
          // overrule them.
          const offer = await appendOffer(contract, state, person, sent, []);
          const { stands, blockers, missing } = standingBlockers(offer.validation);
          const override = stands ? correction.override : undefined;
          const reviewed = await ledger.append({
            type: "reviewed",
            runId,
            at: now(),
            by: person,
            action: "correct",
            offerSeq: offer.seq,
            verdicts,
            ...(answered === undefined ? {} : { answers: answered }),
            changes: Object.entries(correction.values).map(([field, after]) => {
              const note = correction.notes[field];
              return {
                field,
                ...(before !== undefined && Object.hasOwn(before.draft.values, field)
                  ? { before: before.draft.values[field] }
                  : {}),
                after,
                ...(note === undefined ? {} : { note }),
              };
            }),
            // Only an override that settled something is recorded, so a case marked overridden
            // always had a blocker or a gap a person chose to settle over.
            ...(override === undefined ? {} : { override }),
            ...(correction.unjudged === undefined ? {} : { unjudged: correction.unjudged }),
          });
          const refills = await refillsFrom(starts, runId, offer.draft.values, offer.seq, person);
          if (refills.length > 0) await ledger.appendAll(refills);
          const others = othersActive(await membersOf(starts, runId), runId);
          if (others.length > 0) {
            if (stands && override === undefined) return { status: "review", blockers, missing };
            return afterChainReview(runId, starts, { blockers, missing });
          }
          if (stands && override === undefined) return { status: "review", blockers, missing };
          await settleByReview(state, person, offer, reviewed.seq);
          return { status: "settled", values: offer.draft.values, blockers, missing };
        }),
      );
    },

    reject(runId, input): Promise<ReviewResult> {
      return exclusive(runId, () =>
        chained(async () => {
          const { by, reason } = parseReview(rejectInputSchema, input);
          const state = await loadInReview(runId, true);
          const person = reviewerOf(by);
          const at = now();
          const rejection = (run: RunState, why: string): LedgerEvent => {
            const offer = latestOffer(run);
            return {
              type: "reviewed",
              runId: run.start.runId,
              at,
              by: person,
              action: "reject",
              ...(offer === undefined ? {} : { offerSeq: offer.seq }),
              verdicts: [],
              changes: [],
              reason: why,
            };
          };
          // The runs downstream took their input from this one, so they go with it, all in one
          // append; the rest of the chain settles without them once it's ready.
          const starts = await ledger.runs();
          const events = [rejection(state, reason)];
          for (const id of allDownstreamOf(starts, runId)) {
            const downstream = await load(id);
            if (downstream.status === "settled" || downstream.status === "rejected") continue;
            events.push(
              rejection(
                downstream,
                `Its input came from run ${runId}, which was rejected: ${reason}`,
              ),
            );
          }
          await ledger.appendAll(events);
          await settleChain(await membersOf(starts, runId));
          return { status: "rejected", blockers: [], missing: [] };
        }),
      );
    },

    approveRest(runId, input): Promise<ReviewResult> {
      return exclusive(runId, () =>
        chained(async () => {
          const { by } = parseReview(approveRestInputSchema, input);
          await load(runId);
          const starts = await ledger.runs();
          const members = await membersOf(starts, runId);
          const active = members.filter((member) => !isOut(member.standing));
          if (active.length === 0) {
            fail(
              "not_in_review",
              `Every run in run "${runId}"'s chain has settled or been rejected`,
            );
          }
          const undecided: { runId: string; reason: string }[] = [];
          const approving: { state: RunState; offer: StoredEventOf<"offer_made"> }[] = [];
          for (const { state, standing } of active) {
            const id = state.start.runId;
            const leave = (reason: string) => undecided.push({ runId: id, reason });
            const offer = latestOffer(state);
            if (standing.kind === "agent") {
              leave(
                standing.stale
                  ? "went back to its agent after a correction upstream filled its input again: wait for its new submit, or correct it"
                  : "is open: wait for its agent to submit",
              );
            } else if (standing.kind === "blocker") {
              leave(
                "has a correction with a blocker or a gap standing: correct it again, or with an override",
              );
            } else if (standing.kind === "person") {
              if (offer === undefined) {
                leave("has no offer to approve: correct it, or reject it");
                continue;
              }
              const { stands } = standingBlockers(currentValidation(state, offer));
              const flags = flagsOn(state, offer);
              if (stands) {
                leave("has a blocker or a missing field: correct it");
              } else if (flags.length > 0) {
                leave(
                  `has ${flags.length === 1 ? "a flag" : "flags"} to give a verdict on (${flags
                    .map((flag) => `${flag.checkId} at ${flag.path.join(", ")}`)
                    .join("; ")}): approve it with its verdicts`,
                );
              } else {
                approving.push({ state, offer });
              }
            }
          }
          if (approving.length === 0) {
            fail(
              "invalid_review",
              undecided.length > 0
                ? undecided.map(({ runId: id, reason }) => `${id} ${reason}`).join("\n")
                : `No run in run "${runId}"'s chain waits for a decision`,
            );
          }
          const person = reviewerOf(by);
          const at = now();
          await ledger.appendAll(
            approving.map(
              ({ state, offer }): LedgerEvent => ({
                type: "reviewed",
                runId: state.start.runId,
                at,
                by: person,
                action: "approve",
                offerSeq: offer.seq,
                verdicts: [],
                changes: [],
              }),
            ),
          );
          const result = await afterChainReview(runId, starts, { blockers: [], missing: [] });
          return {
            ...result,
            approved: approving.map(({ state }) => state.start.runId),
            ...(undecided.length > 0 ? { undecided } : {}),
          };
        }),
      );
    },
  };

  async function start(
    contract: AnyContract,
    input: unknown,
    runOptions: Parameters<RunApi["startRun"]>[2] & object,
  ): Promise<StartedRun> {
    const name = contract.name;
    const raw = json.safeParse(input ?? (dependenciesOf(contract).length > 0 ? {} : input));
    if (!raw.success) fail("invalid_input", "The input must be JSON");
    const { input: filled, links } = await resolveUpstream(
      contract,
      raw.data,
      runOptions.upstream,
      (id) => ledger.events(id),
    );
    const parsed = contract.input.safeParse(filled);
    if (!parsed.success) fail("invalid_input", z.prettifyError(parsed.error));

    const limit = options.blockedSubmitLimit?.[name] ?? DEFAULT_BLOCKED_SUBMIT_LIMIT;
    const identity = {
      ...(runOptions.client === undefined ? {} : { client: { ...runOptions.client } }),
      ...(runOptions.label === undefined ? {} : { label: runOptions.label }),
      ...(runOptions.fulfiller === undefined
        ? {}
        : {
            fulfiller: {
              name: runOptions.fulfiller.name,
              version: runOptions.fulfiller.version,
              configHash: runOptions.fulfiller.configHash,
            },
          }),
    };
    const contractRef = { name: contract.name, version: contract.version };
    const population = populationKey({ contract: contractRef, ...identity });
    if (parseReplayPopulation(population) !== undefined) {
      // A configuration mistake rather than the agent's, so it isn't a RunError for the agent.
      throw new Error(
        `The label "${runOptions.label}" ends in " replay", which marks a replay's population; choose another`,
      );
    }
    if (runOptions.fulfiller?.swap === true) {
      const latest = (await ledger.qualifications({ population })).at(-1);
      if (latest === undefined || !qualifies(latest)) {
        fail(
          "unqualified",
          latest === undefined
            ? `${population} hasn't replayed the generated evals, so it can't fill ${contract.name} yet`
            : `${population} reproduced ${latest.reproduced} of ${latest.cases.count} generated evals at its latest replay, so it can't fill ${contract.name} yet`,
        );
      }
    }
    const runId = newRunId();
    // The input is recorded as sent and parsed again whenever checks need it, so a schema that
    // transforms still gives checks the same value on replay.
    await ledger.append({
      type: "run_started",
      runId,
      at: now(),
      by: AGENT,
      contract: contractRef,
      stillpoint: STILLPOINT_VERSION,
      input: filled as Json,
      ...identity,
      population,
      blockedSubmitLimit: limit,
      idleLimitHours: options.idleLimitHours?.[name] ?? DEFAULT_IDLE_LIMIT_HOURS,
      agentView: agentViews.get(name) ?? agentViewHash(contract),
      spotCheckEvery: options.spotCheckEvery?.[name] ?? DEFAULT_SPOT_CHECK_EVERY,
      ...(links.length > 0 ? { upstream: [...links] } : {}),
    });
    return startedRun(contract, runId, limit, links);
  }
}

function reviewerOf(by: z.output<typeof reviewerInputSchema>): Reviewer {
  return typeof by === "string" ? { kind: "person", name: by } : { ...by };
}

function parseReview<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) fail("invalid_review", z.prettifyError(parsed.error));
  return parsed.data;
}

/** The blockers on a draft, and whether it can't settle without an override. */
function standingBlockers(validation: RecordedValidation): {
  readonly stands: boolean;
  readonly blockers: RecordedValidation["findings"];
  readonly missing: RecordedValidation["missing"];
} {
  const blockers = validation.findings.filter((finding) => finding.severity === "blocker");
  const { missing } = validation;
  return { stands: blockers.length > 0 || missing.length > 0, blockers, missing };
}

/**
 * The flags a person saw on an offer: its validation's as it stands, and the judgment's at the
 * latest submit that judged it, which are recorded on that submit rather than with the offer.
 */
function flagsOn(state: RunState, offer: StoredEventOf<"offer_made">): StoredFinding[] {
  const judged = state.events.findLast(
    (event): event is StoredEventOf<"submitted"> =>
      event.type === "submitted" && event.offerSeq === offer.seq && event.judgment !== undefined,
  );
  return [
    ...currentValidation(state, offer).findings,
    ...(judged?.judgment?.findings ?? []),
  ].filter((finding) => finding.severity === "flag");
}

type VerdictInput = z.output<typeof approveInputSchema>["verdicts"][number];

/**
 * Verdicts become labels on eval cases, so each must name a flag the person actually saw on
 * the draft they reviewed, and name it once. Judgment flags can share a path, so a verdict on
 * one names its questions unless only one judgment flag sits there; the verdict is recorded
 * with the questions of the flag it names, so it counts toward each one's agreement.
 */
function resolveVerdicts(
  verdicts: readonly VerdictInput[],
  flags: readonly StoredFinding[],
): VerdictInput[] {
  const seen = new Set<string>();
  return verdicts.map((verdict) => {
    const where = `${verdict.checkId} at ${verdict.path.join(", ")}`;
    const atPath = flags.filter(
      (flag) => flag.checkId === verdict.checkId && samePath(flag.path, verdict.path),
    );
    const named = verdict.questions;
    const matches =
      named === undefined
        ? atPath
        : atPath.filter((flag) => sameQuestions(flag.questions ?? [], named));
    const [flag] = matches;
    if (flag === undefined) {
      const on = named === undefined ? "" : ` on ${named.join(", ")}`;
      fail("invalid_review", `There is no flag from ${where}${on} to give a verdict on`);
    }
    if (matches.length > 1) {
      const options = matches.map((m) => (m.questions ?? []).join(", ")).join("; ");
      fail(
        "invalid_review",
        `${where} flagged more than once, on ${options}: name the questions the verdict is on`,
      );
    }
    const key = JSON.stringify([flag.checkId, flag.path, [...(flag.questions ?? [])].sort()]);
    if (seen.has(key)) fail("invalid_review", `${verdict.checkId} has two verdicts on one flag`);
    seen.add(key);
    return {
      checkId: verdict.checkId,
      path: [...verdict.path],
      ...(flag.questions === undefined ? {} : { questions: [...flag.questions] }),
      verdict: verdict.verdict,
    };
  });
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, i) => part === b[i]);
}

function sameQuestions(a: readonly string[], b: readonly string[]): boolean {
  const named = new Set(b);
  return a.length === named.size && a.every((id) => named.has(id));
}

function hasAnswers(
  answers: Readonly<Record<string, Json>> | undefined,
): answers is Readonly<Record<string, Json>> {
  return answers !== undefined && Object.keys(answers).length > 0;
}

/**
 * A reviewer's answers, each parsed by its own question's schema, so agreement compares
 * answers the question takes; a question the judgment doesn't ask, or a contract with no
 * judgment, has nothing to answer.
 */
function checkAnswers(
  contract: AnyContract,
  answers: Readonly<Record<string, Json>>,
): Record<string, Json> {
  const questions = contract.judgment?.questions;
  if (questions === undefined) {
    fail("invalid_review", `${contract.name} has no judgment, so it has no questions to answer`);
  }
  const checked: Record<string, Json> = {};
  for (const [id, answer] of Object.entries(answers)) {
    const question = Object.hasOwn(questions, id) ? questions[id] : undefined;
    if (question === undefined) {
      fail(
        "invalid_review",
        `${contract.name}'s judgment asks no question "${id}"; it asks ${Object.keys(questions).join(", ")}`,
      );
    }
    const parsed = question.answer.safeParse(answer);
    if (!parsed.success) {
      fail(
        "invalid_review",
        `The answer to "${id}" isn't one it takes: ${z.prettifyError(parsed.error)}`,
      );
    }
    const asJson = json.safeParse(parsed.data);
    if (!asJson.success) fail("invalid_review", `The answer to "${id}" doesn't parse to JSON`);
    checked[id] = asJson.data;
  }
  return checked;
}

/**
 * A run's own view: its status, and its latest submit's reasons, or, for a run a refill sent
 * back to its agent, why. A run filled from upstream runs also shows its input and upstream
 * values as they stand.
 */
function runView(state: RunState): RunView {
  const { runId, contract, population } = state.start;
  const reasons: Reason[] = isStale(state)
    ? [refilledReason(state)]
    : [...(state.lastSubmit?.reasons ?? [])];
  return {
    runId,
    contract: { ...contract },
    population,
    status: state.status,
    reasons: reasons.map(explainReason),
    ...(state.settled === undefined ? {} : { values: state.settled.values }),
    ...(state.upstream.length === 0
      ? {}
      : {
          input: state.input as Json,
          upstream: state.upstream.map(upstreamView),
          blockedSubmitLimit: state.start.blockedSubmitLimit,
        }),
  };
}

/** The upstream runs and fields the latest refill changed, against the links before it. */
function refilledReason(state: RunState): Reason {
  const refill = state.refill;
  if (refill === undefined) throw new Error(`Run ${state.start.runId} was never refilled`);
  const before = foldRun(state.events.filter((event) => event.seq < refill.seq))?.upstream ?? [];
  const runs = new Set<string>();
  const fields = new Set<string>();
  refill.upstream.forEach((link, i) => {
    const was = before[i];
    const changed = was === undefined ? Object.keys(link.values) : changedFields(was, link.values);
    if (changed.length === 0) return;
    runs.add(link.runId);
    for (const field of changed) fields.add(field);
  });
  // A refill always changes something; were it ever to record none, it still names its runs.
  return {
    kind: "refilled",
    runs: runs.size > 0 ? [...runs] : refill.upstream.map((link) => link.runId),
    fields: fields.size > 0 ? [...fields] : Object.keys(refill.upstream[0]?.values ?? {}),
  };
}

function upstreamView(link: UpstreamLink): NonNullable<StartedRun["upstream"]>[number] {
  return {
    dependency: link.dependency,
    runId: link.runId,
    sourceId: link.sourceId,
    values: link.values,
  };
}

function contractsByName(options: LoopOptions): ReadonlyMap<string, AnyContract> {
  const byName = new Map<string, AnyContract>();
  for (const contract of options.contracts) {
    if (byName.has(contract.name)) {
      throw new Error(`Two contracts are named "${contract.name}"; one loop can host only one`);
    }
    byName.set(contract.name, contract);
    // Without a source a judged contract's runs could never be judged, and settling them
    // unjudged would pass off the checks alone as the contract's whole rules.
    if (contract.judgment !== undefined && options.judgment === undefined) {
      throw new Error(
        `Contract "${contract.name}" has a judgment, so the loop needs a judgment source to answer it`,
      );
    }
  }
  for (const [name, limit] of Object.entries(options.blockedSubmitLimit ?? {})) {
    if (!byName.has(name)) throw new Error(`A blocked-submit limit names no contract: "${name}"`);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`The blocked-submit limit for "${name}" must be a positive integer`);
    }
  }
  for (const [name, hours] of Object.entries(options.idleLimitHours ?? {})) {
    if (!byName.has(name)) throw new Error(`An idle limit names no contract: "${name}"`);
    if (!(Number.isFinite(hours) && hours > 0)) {
      throw new Error(`The idle limit for "${name}" must be a positive number of hours`);
    }
  }
  for (const [name, every] of Object.entries(options.spotCheckEvery ?? {})) {
    if (!byName.has(name)) throw new Error(`A spot-check share names no contract: "${name}"`);
    if (!Number.isInteger(every) || every < 1) {
      throw new Error(`The spot-check share for "${name}" must be a positive integer`);
    }
  }
  return byName;
}

/**
 * Runs the calls under one key, a run or a population, one at a time. Each call reads the
 * history, decides and appends, so two calls interleaving their awaits could both decide on the
 * same history; calls under different keys still run side by side. Keys are always taken in
 * one order, a run's, then a population's, then the chains', and never the other way round, so
 * no two calls wait on each other.
 */
function perKeyQueue(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return (key, work) => {
    const next = (tails.get(key) ?? Promise.resolve()).then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return next;
  };
}

/** What `start_run` returns for a contract: its fields, checks and coverage, and its upstream. */
export function startedRun(
  contract: AnyContract,
  runId: string,
  limit: number,
  links: readonly UpstreamLink[] = [],
): StartedRun {
  const described = (field: Parameters<typeof describeField>[0]) => {
    const description = describeField(field);
    return description === undefined ? {} : { description };
  };
  return {
    runId,
    contract: { name: contract.name, version: contract.version },
    fields: Object.entries(contract.fields).map(([name, field]) =>
      field.kind === "list"
        ? {
            name,
            kind: field.kind,
            ...described(field),
            parts: Object.entries(field.parts).map(([part, leaf]) => ({
              name: part,
              kind: leaf.kind,
              ...described(leaf),
            })),
          }
        : { name, kind: field.kind, ...described(field) },
    ),
    checks: contract.checks.map((check) => ({
      id: check.id,
      severity: check.severity,
      covers: [...check.covers],
      gate: check.gate === true,
    })),
    unchecked: [...coverage(contract).unchecked],
    judged: [...coverage(contract).judged],
    blockedSubmitLimit: limit,
    ...(links.length === 0 ? {} : { upstream: links.map(upstreamView) }),
  };
}

type Called = { readonly ok: true; readonly content: Json } | { readonly ok: false; error: string };

/**
 * Runs a lookup and holds its result to the lookup's schema. The result is recorded as the
 * lookup returned it, not as parsed, so checks reading it later parse the same input again.
 */
async function callLookup(
  declared: AnyContract["lookups"][number],
  args: unknown,
): Promise<Called> {
  let result: unknown;
  try {
    result = await declared.run(args);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const parsed = declared.output.safeParse(result);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Its result doesn't match its schema: ${z.prettifyError(parsed.error)}`,
    };
  }
  const content = json.safeParse(result);
  if (!content.success)
    return { ok: false, error: "Its result isn't JSON, so it can't be recorded" };
  return { ok: true, content: content.data };
}

/**
 * `lookup-1`, `lookup-2`, ... skipping any id already taken, since the agent may have supplied
 * text under an id this scheme would give a later call.
 */
function nextSourceId(sources: readonly Source[], lookup: string): string {
  const taken = new Set(sources.map((source) => source.id));
  let n = sources.filter((source) => source.kind === "lookup" && source.lookup === lookup).length;
  let id: string;
  do {
    n += 1;
    id = `${lookup}-${n}`;
  } while (taken.has(id));
  return id;
}

function recordValidation(validation: Validation): RecordedValidation {
  return {
    outcome: validation.outcome,
    findings: validation.findings.map(recordFinding),
    missing: [...validation.missing],
  };
}

function offerResult(offer: StoredEventOf<"offer_made">): OfferResult {
  const { outcome, findings, missing } = offer.validation;
  return {
    offerSeq: offer.seq,
    outcome,
    complete: missing.length === 0,
    findings: findings.map(recordFinding),
    missing: [...missing],
  };
}

function fail(code: RunErrorCode, message: string): never {
  throw new RunError(code, message);
}
