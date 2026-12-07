import { z } from "zod";
import {
  type AnyContract,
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
  type LedgerEventOf,
  populationKey,
  qualifies,
  type Reviewer,
  recordFinding,
  type StoredEventOf,
  type StoredFinding,
} from "../ledger/index.ts";
import { agentViewHash } from "../schema/index.ts";
import { coverage, validate } from "../validate/index.ts";
import {
  approveInputSchema,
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
import { EMPTY_DRAFT, mergeOffer } from "./merge.ts";
import { explainReason } from "./reasons.ts";
import { decideSubmit, isCleanSubmitAtAuto, type SubmitJudgment } from "./rules.ts";
import { foldRun, latestOffer, type RunState, sourcesAt } from "./state.ts";

const json = z.json();
type Json = z.output<typeof json>;
type RecordedValidation = LedgerEventOf<"offer_made">["validation"];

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

/**
 * The loop: runs, lookups, offers, submits and reviews over one ledger. Every call reads the
 * run's history from the ledger, decides, and appends; ids and times come only from the options,
 * so the same calls over the same ledger record the same events.
 */
export function createLoop(options: LoopOptions): RunApi & ReviewApi {
  const { ledger, now, newRunId } = options;
  const contracts = contractsByName(options);
  // What each contract shows an agent doesn't change while the loop runs, so it's hashed once.
  const agentViews = new Map(
    [...contracts].map(([name, contract]) => [name, agentViewHash(contract)]),
  );
  const exclusive = perKeyQueue();
  const exclusivePopulation = perKeyQueue();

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
  async function loadInReview(runId: string): Promise<RunState> {
    const state = await load(runId);
    if (state.status !== "review") {
      fail("not_in_review", `Run "${runId}" is ${state.status}, not waiting for review`);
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
  ): RecordedValidation {
    const run: RunContext = {
      input: contract.input.parse(state.input),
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
    const { findings, missing } = offer.validation;
    const blocked = findings.some((finding) => finding.severity === "blocker");
    if (judgment === undefined || missing.length > 0 || blocked) return { judgment: undefined };
    // The sources the offer was validated against, so a lookup made since can't change what
    // the model is shown or what the checks read beside the answers.
    const sources = sourcesAt(state, offer.seq);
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

  return {
    async startRun(name, input, runOptions = {}): Promise<StartedRun> {
      const contract = contracts.get(name);
      if (contract === undefined) fail("unknown_contract", `This loop hosts no contract "${name}"`);
      const raw = json.safeParse(input);
      if (!raw.success) fail("invalid_input", "The input must be JSON");
      const parsed = contract.input.safeParse(raw.data);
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
        input: raw.data,
        ...identity,
        population,
        blockedSubmitLimit: limit,
        idleLimitHours: options.idleLimitHours?.[name] ?? DEFAULT_IDLE_LIMIT_HOURS,
        agentView: agentViews.get(name) ?? agentViewHash(contract),
        spotCheckEvery: options.spotCheckEvery?.[name] ?? DEFAULT_SPOT_CHECK_EVERY,
      });
      return startedRun(contract, runId, limit);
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
      return exclusive(runId, async () => {
        const { state, contract } = await loadOpen(runId);
        // An offer refused before it's judged is recorded with its error, so a refusal leaves
        // the same record whichever way the offer came: the tools or the run wrapper.
        const refuse = async (error: string): Promise<never> => {
          const raw = json.safeParse(offer);
          const sent = raw.success ? raw.data : null;
          await ledger.append({ type: "offer_refused", runId, at: now(), by: AGENT, sent, error });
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
      });
    },

    submit(runId, mode): Promise<SubmitResult> {
      return exclusive(runId, async () => {
        const parsedMode = submitModeSchema.safeParse(mode);
        if (!parsedMode.success)
          fail("invalid_mode", `Submit "complete" or "as_is", not ${String(mode)}`);
        const { state, contract } = await loadOpen(runId);
        const { population } = state.start;
        const offer = latestOffer(state);
        // Judged under the run's lock but before the population's, so a slow model holds up
        // only its own run, never the other runs of its population.
        const { judgment, recorded } =
          offer === undefined
            ? { judgment: undefined }
            : await judgeAtSubmit(contract, state, offer);
        // Whether a clean run is the population's Nth hangs on the submits of its other runs,
        // so this run's lock isn't enough: two runs of one population submitting at once would
        // both count the same earlier submits, and either both be spot checked or, worse, both
        // settle and skip the Nth. Submits of one population therefore take turns, from reading
        // the count to appending the result. That holds within one loop; two loops appending to
        // one ledger can still collide, since the ledger has no conditional append to stop it.
        return exclusivePopulation(population, async () => {
          // The draft's validation was recorded with its offer; with no offer yet, the empty
          // draft is judged now, and is missing every field.
          const validation = offer?.validation ?? judge(contract, state, EMPTY_DRAFT);
          const rung = await ledger.rungOf(population);
          const limit = state.start.blockedSubmitLimit;
          const { result, reasons, blockedSubmits } = decideSubmit(validation, judgment, {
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
          const submitted = await ledger.append({
            type: "submitted",
            runId,
            at: now(),
            by: AGENT,
            mode: parsedMode.data,
            ...(offer === undefined ? {} : { offerSeq: offer.seq }),
            result,
            reasons: [...reasons],
            ...(recorded === undefined ? {} : { judgment: recorded }),
          });
          const outcome = {
            result,
            reasons: reasons.map(explainReason),
            blockedSubmits,
            blockedSubmitLimit: limit,
          };
          if (result !== "settled" || offer === undefined) return outcome;
          await ledger.append({
            type: "settled",
            runId,
            at: now(),
            by: AGENT,
            offerSeq: offer.seq,
            values: offer.draft.values,
            via: { type: "submitted", seq: submitted.seq },
          });
          return { ...outcome, values: offer.draft.values };
        });
      });
    },

    async getRun(runId): Promise<RunView> {
      return runView(await load(runId));
    },

    async waiting(filter = {}): Promise<readonly RunView[]> {
      const views: RunView[] = [];
      for (const start of await ledger.runs(filter)) {
        const state = foldRun(await ledger.events(start.runId));
        if (state?.status === "review") views.push(runView(state));
      }
      return views;
    },

    async show(runId): Promise<RunDetail> {
      const state = await load(runId);
      const offer = latestOffer(state);
      return {
        view: runView(state),
        draft: offer?.draft,
        offerSeq: offer?.seq,
        history: state.events,
      };
    },

    approve(runId, input): Promise<ReviewResult> {
      return exclusive(runId, async () => {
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
        if (standingBlockers(offer.validation).stands) {
          fail(
            "blocked_draft",
            "An approval can't settle a draft with a blocker or a missing field; correct it, or correct it with an override",
          );
        }
        const resolved = resolveVerdicts(verdicts, flagsOn(state, offer));
        // The contract is needed only to check answers against its questions, so a plain
        // approval reads the ledger alone.
        const answered = hasAnswers(answers) ? checkAnswers(contractOf(state), answers) : undefined;
        const person = reviewerOf(by);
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
        await settleByReview(state, person, offer, reviewed.seq);
        return { status: "settled", values: offer.draft.values, blockers: [], missing: [] };
      });
    },

    correct(runId, input): Promise<ReviewResult> {
      return exclusive(runId, async () => {
        const correction = parseReview(correctInputSchema, input);
        const state = await loadInReview(runId);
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
        // The person's values are an offer like the agent's, so they are validated the same way
        // and the case records exactly what the person changed. Flags don't hold a correction:
        // the person reading them is the review a flag asks for. Nor does the judgment run: a
        // person's values are their own judgment, and a model's answers can't overrule them.
        const offer = await appendOffer(
          contract,
          state,
          person,
          { values: correction.values, citations: correction.citations },
          [],
        );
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
        if (stands && override === undefined) return { status: "review", blockers, missing };
        await settleByReview(state, person, offer, reviewed.seq);
        return { status: "settled", values: offer.draft.values, blockers, missing };
      });
    },

    reject(runId, input): Promise<ReviewResult> {
      return exclusive(runId, async () => {
        const { by, reason } = parseReview(rejectInputSchema, input);
        const state = await loadInReview(runId);
        const offer = latestOffer(state);
        await ledger.append({
          type: "reviewed",
          runId,
          at: now(),
          by: reviewerOf(by),
          action: "reject",
          ...(offer === undefined ? {} : { offerSeq: offer.seq }),
          verdicts: [],
          changes: [],
          reason,
        });
        return { status: "rejected", blockers: [], missing: [] };
      });
    },
  };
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
 * The flags a person saw on an offer: its validation's, and the judgment's at the latest submit
 * that judged it, which are recorded on that submit rather than with the offer.
 */
function flagsOn(state: RunState, offer: StoredEventOf<"offer_made">): StoredFinding[] {
  const judged = state.events.findLast(
    (event): event is StoredEventOf<"submitted"> =>
      event.type === "submitted" && event.offerSeq === offer.seq && event.judgment !== undefined,
  );
  return [...offer.validation.findings, ...(judged?.judgment?.findings ?? [])].filter(
    (finding) => finding.severity === "flag",
  );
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

function runView(state: RunState): RunView {
  const { runId, contract, population } = state.start;
  return {
    runId,
    contract: { ...contract },
    population,
    status: state.status,
    reasons: (state.lastSubmit?.reasons ?? []).map(explainReason),
    ...(state.settled === undefined ? {} : { values: state.settled.values }),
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
 * same history; calls under different keys still run side by side. A submit holds its run's
 * key and then its population's, and nothing takes them the other way round, so the two never
 * wait on each other.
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

function startedRun(contract: AnyContract, runId: string, limit: number): StartedRun {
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

/** A draft as validation reads it; JSON never holds an undefined `at`, so dropping one is safe. */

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
