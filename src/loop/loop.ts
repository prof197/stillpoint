import { z } from "zod";
import {
  type AnyContract,
  type Citation,
  describeField,
  hashJson,
  type Offer,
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
  type StoredEventOf,
} from "../ledger/index.ts";
import { coverage, validate } from "../validate/index.ts";
import {
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  type LookupCallResult,
  type LoopOptions,
  type OfferResult,
  offerInputSchema,
  type RunApi,
  RunError,
  type RunErrorCode,
  type RunView,
  type StartedRun,
  type SubmitResult,
  submitModeSchema,
} from "./api.ts";
import { EMPTY_DRAFT, mergeOffer } from "./merge.ts";
import { decideSubmit } from "./rules.ts";
import { foldRun, latestOffer, type RunState } from "./state.ts";

const json = z.json();
type Json = z.output<typeof json>;
type RecordedValidation = LedgerEventOf<"offer_made">["validation"];

const AGENT: Actor = { kind: "agent" };

/**
 * The loop: runs, lookups, offers, submits and reviews over one ledger. Every call reads the
 * run's history from the ledger, decides, and appends; ids and times come only from the options,
 * so the same calls over the same ledger record the same events.
 */
export function createLoop(options: LoopOptions): RunApi {
  const { ledger, now, newRunId } = options;
  const contracts = contractsByName(options);
  const exclusive = perRunQueue();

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
      input: contract.input.parse(state.start.input),
      startedAt: state.start.at,
      sources,
    };
    return recordValidation(validate(contract, asOffer(draft), run));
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
        ...(runOptions.fulfiller === undefined ? {} : { fulfiller: { ...runOptions.fulfiller } }),
      };
      const contractRef = { name: contract.name, version: contract.version };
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
        population: populationKey({ contract: contractRef, ...identity }),
        blockedSubmitLimit: limit,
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
        // A call with bad arguments never reaches the lookup, so nothing happened that a run
        // could cite or replay; only the agent hears about it.
        const rawArgs = json.safeParse(args);
        if (!rawArgs.success) fail("invalid_args", "The arguments must be JSON");
        const parsedArgs = declared.input.safeParse(rawArgs.data);
        if (!parsedArgs.success) fail("invalid_args", z.prettifyError(parsedArgs.error));

        const called = await callLookup(declared, parsedArgs.data);
        const event = {
          type: "lookup_called" as const,
          runId,
          at: now(),
          by: AGENT,
          lookup: name,
          args: rawArgs.data,
        };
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
        const parsed = offerInputSchema.safeParse(offer);
        if (!parsed.success) fail("invalid_offer", z.prettifyError(parsed.error));
        const taken = new Set(state.sources.map((source) => source.id));
        for (const { id } of parsed.data.supplied) {
          if (taken.has(id)) {
            fail("invalid_offer", `Source id "${id}" is taken; supply the text under a new id`);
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
        if (!parsedMode.success) fail("invalid_mode", `Submit "complete" or "as_is", not ${mode}`);
        const { state, contract } = await loadOpen(runId);
        const offer = latestOffer(state);
        // The draft's validation was recorded with its offer; with no offer yet, the empty
        // draft is judged now, and is missing every field.
        const validation = offer?.validation ?? judge(contract, state, EMPTY_DRAFT);
        const rung = await ledger.rungOf(state.start.population);
        const limit = state.start.blockedSubmitLimit;
        const { result, reasons, blockedSubmits } = decideSubmit(validation, {
          mode: parsedMode.data,
          rung,
          blockedSubmits: state.blockedSubmits,
          limit,
        });
        if (result === "settled" && offer === undefined) {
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
        });
        const outcome = {
          result,
          reasons: [...reasons],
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
    },

    async getRun(runId): Promise<RunView> {
      return runView(await load(runId));
    },
  };
}

function runView(state: RunState): RunView {
  const { runId, contract, population } = state.start;
  return {
    runId,
    contract: { ...contract },
    population,
    status: state.status,
    reasons: [...(state.lastSubmit?.reasons ?? [])],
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
  }
  for (const [name, limit] of Object.entries(options.blockedSubmitLimit ?? {})) {
    if (!byName.has(name)) throw new Error(`A blocked-submit limit names no contract: "${name}"`);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error(`The blocked-submit limit for "${name}" must be a positive integer`);
    }
  }
  return byName;
}

/**
 * Runs one run's calls one at a time. Each call reads the history, decides and appends, so two
 * calls on one run interleaving their awaits could both decide on the same history; calls on
 * different runs still run side by side.
 */
function perRunQueue(): <T>(runId: string, work: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<unknown>>();
  return (runId, work) => {
    const next = (tails.get(runId) ?? Promise.resolve()).then(work, work);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    tails.set(runId, tail);
    void tail.then(() => {
      if (tails.get(runId) === tail) tails.delete(runId);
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
function asOffer(draft: Draft): Offer {
  const citations = Object.entries(draft.citations).map(([path, list]): [string, Citation[]] => [
    path,
    list.map(({ source, at }) => (at === undefined ? { source } : { source, at })),
  ]);
  return { values: draft.values, citations: Object.fromEntries(citations) };
}

function recordValidation(validation: Validation): RecordedValidation {
  return {
    outcome: validation.outcome,
    findings: validation.findings.map((finding) => ({ ...finding, path: [...finding.path] })),
    missing: [...validation.missing],
  };
}

function offerResult(offer: StoredEventOf<"offer_made">): OfferResult {
  const { outcome, findings, missing } = offer.validation;
  return {
    offerSeq: offer.seq,
    outcome,
    complete: missing.length === 0,
    findings: findings.map((finding) => ({ ...finding, path: [...finding.path] })),
    missing: [...missing],
  };
}

function fail(code: RunErrorCode, message: string): never {
  throw new RunError(code, message);
}
