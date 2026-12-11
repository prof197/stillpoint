import { z } from "zod";
import {
  type AnyContract,
  type AnyLookup,
  canonicalJson,
  defineContract,
  isContract,
  type JudgmentSource,
  lookup,
} from "../contract/index.ts";
import {
  type Draft,
  type LabeledCase,
  MemoryLedger,
  type StoredEvent,
  type StoredEventOf,
  type StoredFinding,
} from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import type { AnyFulfiller } from "./fulfiller.ts";
import { RunAttemptError, run } from "./run.ts";

export interface ReplayOptions {
  /**
   * The judgment's recorded answers by request key: from the ledger's judged events or a
   * committed cache. A request with none fails the judgment, as a miss in a cache with live
   * judgment off does, unless `judgment` answers it.
   */
  readonly answers?: (key: string) => Readonly<Record<string, unknown>> | undefined;
  /**
   * Where a request the recorded answers lack goes: a model behind a cache and a spending
   * limit, say. Without one, replay never calls a model.
   */
  readonly judgment?: JudgmentSource;
}

/** How a case is replayed under a version of its contract, the same one or a later one. */
export interface ReplayAgainOptions extends ReplayOptions {
  /** The label the fulfiller's runs carry, recorded on the replayed run. */
  readonly label?: string;
}

/** A labeled case filled again by a fulfiller, offline, in a ledger of its own. */
export interface Replay {
  /** The replayed run's id; absent when the loop refused to start it. */
  readonly runId?: string;
  /** The replayed run's history, as its in-memory ledger holds it. */
  readonly events: readonly StoredEvent[];
  /** The fulfiller's draft at its last offer; undefined when it never offered. */
  readonly draft: Draft | undefined;
  /**
   * The findings on that draft: its checks', recorded with the offer, and its judgment's, when
   * the last submit judged it.
   */
  readonly findings: readonly StoredFinding[];
  /** Whether the last submit judged that draft with answers, so its judgment findings stand. */
  readonly judged: boolean;
  /** Why the last submit had no judgment answers, when it needed them. */
  readonly judgmentError?: string;
  /** Why the run stopped before a submit settled it or sent it to review. */
  readonly error?: string;
}

export const NO_RECORDED_ANSWERS =
  "No recorded answers for this request, and replay never calls a model";

/**
 * Fills a labeled case again with any fulfiller, offline, under the version of its contract it
 * ran under (see `replayAgain`). A case of another version is refused: `replayAgain` replays one
 * under a later version.
 *
 * A case filled from upstream runs isn't replayed yet: the loop can't start a run from them, and
 * a run started on the filled input alone would have no upstream sources to cite.
 */
export async function replayCase(
  contract: AnyContract,
  labeled: LabeledCase,
  fulfiller: AnyFulfiller,
  options: ReplayOptions = {},
): Promise<Replay> {
  if (!isContract(contract)) throw new Error("replayCase needs a contract made by defineContract.");
  const named = `Case ${labeled.runId}.${labeled.reviewSeq}`;
  if (labeled.contract.name !== contract.name || labeled.contract.version !== contract.version) {
    throw new Error(
      `${named} fills ${labeled.contract.name} version ${labeled.contract.version}, not ${contract.name} version ${contract.version}`,
    );
  }
  if (labeled.upstream !== undefined) {
    throw new Error(`${named} was filled from upstream runs, which replay can't start a run from`);
  }
  const { unserved: _, ...replay } = await replayAgain(contract, labeled, fulfiller, options);
  return replay;
}

/** A replay, with the first lookup call it made that the case never recorded. */
export interface ReplayAttempt extends Replay {
  /** Why the fulfiller's first call the case can't serve failed: replay has no result for it. */
  readonly unserved?: string;
}

/**
 * Fills a labeled case again with any fulfiller, offline, under the version of its contract it
 * ran under or a later one, in a ledger of its own: the fulfiller gets the case's input, parsed
 * by this version's input schema, and each lookup serves the results the case recorded for the
 * same lookup and arguments again, so every fulfiller sees what the agent saw. Arguments are
 * parsed by this version's lookup schema and compared as canonical JSON. Calls with the same
 * arguments get the case's results in the order it made them, the last again once they run out,
 * so a recorded failure fails again. A call the case never made fails like any failed lookup,
 * is recorded so, and is named in `unserved`. The run starts when the case did, so checks that
 * read the start see the same instant.
 */
export async function replayAgain(
  contract: AnyContract,
  labeled: LabeledCase,
  fulfiller: AnyFulfiller,
  options: ReplayAgainOptions = {},
): Promise<ReplayAttempt> {
  if (!isContract(contract)) throw new Error("replay needs a contract made by defineContract.");
  const named = `Case ${labeled.runId}.${labeled.reviewSeq}`;
  if (labeled.contract.name !== contract.name || labeled.contract.version > contract.version) {
    throw new Error(
      `${named} fills ${labeled.contract.name} version ${labeled.contract.version}, not ${contract.name} version ${contract.version} or earlier`,
    );
  }

  const ledger = new MemoryLedger();
  const unserved: string[] = [];
  const replayed = defineContract({
    ...contract,
    lookups: contract.lookups.map((declared) =>
      servedAgain(declared, labeled, (why) => unserved.push(why)),
    ),
  });
  const api = createLoop({
    ledger,
    contracts: [replayed],
    now: () => labeled.startedAt,
    newRunId: () => `replay-${labeled.runId}-${labeled.reviewSeq}`,
    ...(contract.judgment === undefined ? {} : { judgment: answering(options) }),
  });

  let runId: string | undefined;
  let error: string | undefined;
  try {
    const label = options.label === undefined ? {} : { label: options.label };
    runId = (await run(replayed, labeled.input, fulfiller, { api, ...label })).runId;
  } catch (cause) {
    if (cause instanceof RunAttemptError) runId = cause.runId;
    const why = cause instanceof RunAttemptError ? cause.cause : cause;
    error = why instanceof Error ? why.message : String(why);
  }
  const events = runId === undefined ? [] : await ledger.events(runId);
  const offer = events.findLast(
    (event): event is StoredEventOf<"offer_made"> => event.type === "offer_made",
  );
  const submit = events.findLast(
    (event): event is StoredEventOf<"submitted"> => event.type === "submitted",
  );
  // A judgment finding belongs to the draft its submit judged, which is the last offer only if
  // nothing was offered after that submit.
  const judged = submit !== undefined && submit.offerSeq === offer?.seq ? submit : undefined;
  const judgmentError = judged?.reasons.find((reason) => reason.kind === "judgment_failed");
  const [firstUnserved] = unserved;
  return {
    ...(runId === undefined ? {} : { runId }),
    events,
    draft: offer?.draft,
    findings: [...(offer?.validation.findings ?? []), ...(judged?.judgment?.findings ?? [])],
    judged: judged?.judgment !== undefined,
    ...(judgmentError === undefined ? {} : { judgmentError: judgmentError.error }),
    ...(error === undefined ? {} : { error }),
    ...(firstUnserved === undefined ? {} : { unserved: firstUnserved }),
  };
}

/**
 * A case replayed, or why it can't be. A case that can't be replayed says nothing about the
 * fulfiller, so it's reported with its reason and never counted, as a match or as a miss.
 */
export type ReplayOutcome =
  | { readonly replayable: true; readonly replay: ReplayAttempt }
  | { readonly replayable: false; readonly reason: string };

/**
 * Replays a case under this version of its contract, or says why it can't be replayed: it was
 * filled from upstream runs, which the loop can't start a run from; its input doesn't parse
 * under this version; or the fulfiller called a lookup with arguments the case never recorded,
 * a lookup the case never called included, so what it offered rests on a result replay never
 * had. Any other failure, a fulfiller that throws or never offers, is the fulfiller's, and the
 * case stays replayable: a swap must handle every case.
 */
export async function tryReplay(
  contract: AnyContract,
  labeled: LabeledCase,
  fulfiller: AnyFulfiller,
  options: ReplayAgainOptions = {},
): Promise<ReplayOutcome> {
  if (!isContract(contract)) throw new Error("replay needs a contract made by defineContract.");
  if (labeled.upstream !== undefined) {
    return {
      replayable: false,
      reason: "It was filled from upstream runs, which replay can't start a run from",
    };
  }
  const input = contract.input.safeParse(labeled.input);
  if (!input.success) {
    return {
      replayable: false,
      reason: `Its input doesn't parse under version ${contract.version}: ${z.prettifyError(input.error)}`,
    };
  }
  const replay = await replayAgain(contract, labeled, fulfiller, options);
  if (replay.unserved !== undefined) return { replayable: false, reason: replay.unserved };
  // The input parsed, so only the loop's own refusal leaves no run; there's nothing to count.
  if (replay.runId === undefined) {
    return { replayable: false, reason: replay.error ?? "The loop started no run" };
  }
  return { replayable: true, replay };
}

/**
 * A lookup that serves the case's recorded results for its calls, and calls nothing. A call the
 * case never made is told to `missed` before it fails.
 */
function servedAgain(
  declared: AnyLookup,
  labeled: LabeledCase,
  missed: (why: string) => void,
): AnyLookup {
  const byArgs = new Map<string, LabeledCase["lookups"][number]["result"][]>();
  for (const call of labeled.lookups) {
    if (call.lookup !== declared.name) continue;
    // Arguments that never parsed never reached the lookup, so there's no result to serve.
    const parsed = declared.input.safeParse(call.args);
    if (!parsed.success) continue;
    const key = canonicalJson(parsed.data);
    byArgs.set(key, [...(byArgs.get(key) ?? []), call.result]);
  }
  const served = new Map<string, number>();
  return lookup({
    ...declared,
    run: (args: unknown) => {
      const key = canonicalJson(args);
      const results = byArgs.get(key);
      if (results === undefined) {
        const why = `The case never called ${declared.name} with ${key}, so replay has no result to serve`;
        missed(why);
        throw new Error(why);
      }
      const index = Math.min(served.get(key) ?? 0, results.length - 1);
      served.set(key, index + 1);
      const result = results[index];
      if (result === undefined) throw new Error(`No result recorded for ${declared.name}`);
      if (!result.ok) throw new Error(result.error);
      return result.content;
    },
  });
}

/**
 * Answers from the recorded ones first, then from the source given; a request neither answers
 * fails the judgment, which leaves the replay unjudged rather than calling a model unasked.
 */
function answering(options: ReplayOptions): JudgmentSource {
  return async (request) => {
    const answers = options.answers?.(request.key);
    if (answers !== undefined) return { ok: true, answers, cached: true, costUsd: 0 };
    if (options.judgment !== undefined) return options.judgment(request);
    return { ok: false, error: NO_RECORDED_ANSWERS, costUsd: 0 };
  };
}
