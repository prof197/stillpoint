import { type AnyContract, isContract } from "../contract/index.ts";
import {
  type Automated,
  type LabeledCase,
  type Ledger,
  type LedgerEvent,
  type ReadonlyLedger,
  type ReplayRecord,
  type Reviewer,
  replayPopulationKey,
  type StoredEvent,
  type StoredEventOf,
  type StoredReplayRecord,
} from "../ledger/index.ts";
import { type AnyFulfiller, isFulfiller } from "./fulfiller.ts";
import { type Replay, type ReplayOptions, tryReplay } from "./replay.ts";
import { freeRules, scoreFields } from "./score.ts";

/** The automated reviewer that scores replays against the cases' accepted values. */
export const REPLAY_REVIEWER = Object.freeze({ kind: "automated", name: "replay" } as const);

export interface ReplayCasesOptions extends ReplayOptions {
  /**
   * Where the replays are recorded, under the fulfiller's replay population. Its judged events
   * answer the judgment beside `answers`: a key names the same request whichever run put it.
   */
  readonly ledger: Ledger;
  /** When the replay ran, ISO 8601 with an offset. */
  readonly at: string;
  /** Who ran it: a person, by name, or an automated actor such as CI. */
  readonly by: string | Automated;
  /** The label the fulfiller's live runs carry, which is part of its populations' keys. */
  readonly label?: string;
}

/** One case replayed and recorded: the replay run, the case it fills again, and what it did. */
export interface ReplayedRun {
  /** The replay run's id in the ledger. */
  readonly runId: string;
  /** The case, by its run, the review that labeled it and the version it ran under. */
  readonly of: ReplayRecord["runs"][number]["of"];
  /** The replay as it ran, in a ledger of its own, before it was recorded. */
  readonly replay: Replay;
  /**
   * The automated score of its last offer, field by field; absent when it never offered, which
   * leaves nothing to score. A score with a `new` field waits for a person (see `judgeReplay`).
   */
  readonly scored?: StoredEventOf<"replay_scored">;
}

/** A pass of replay over captured cases, as recorded. */
export interface ReplayPass {
  /** The record of the pass, under the replay population: its runs and the cases not replayable. */
  readonly record: StoredReplayRecord;
  readonly runs: readonly ReplayedRun[];
}

/**
 * Replays captured cases through a fulfiller under this version of their contract, offline, and
 * records each replay in the ledger under the fulfiller's replay population (its live
 * population's key with ` replay` at the end), marked with the case it fills again. Each case
 * replays first in a ledger of its own (see `tryReplay`); only a replayable one is copied in,
 * so a case replay can't fill leaves no run behind, only its reason in the pass's record.
 * Replay runs never settle and are never reviewed, so no live count can take one for a run.
 *
 * Cases of this version or an earlier one count; a case without accepted values, a rejected
 * one, has nothing to replay against and is passed over.
 */
export async function replayCases(
  contract: AnyContract,
  cases: readonly LabeledCase[],
  fulfiller: AnyFulfiller,
  options: ReplayCasesOptions,
): Promise<ReplayPass> {
  if (!isContract(contract)) {
    throw new Error("replayCases needs a contract made by defineContract.");
  }
  if (!isFulfiller(fulfiller)) {
    throw new Error("replayCases needs a fulfiller made by defineFulfiller.");
  }
  const settled = settledCases(contract, cases);
  const free = freeRules(contract, contract.free ?? []);
  const { ledger } = options;
  const recorded = await answersIn(ledger, contract.name);
  const answers = (key: string) => options.answers?.(key) ?? recorded.get(key);
  const label = options.label === undefined ? {} : { label: options.label };
  const { name, version, configHash } = fulfiller.identity;
  const contractRef = { name: contract.name, version: contract.version };
  const population = replayPopulationKey({
    contract: contractRef,
    fulfiller: { name, version, configHash },
    ...label,
  });

  const runs: ReplayedRun[] = [];
  const notReplayable: ReplayRecord["notReplayable"][number][] = [];
  for (const labeled of settled) {
    const of = {
      runId: labeled.runId,
      reviewSeq: labeled.reviewSeq,
      version: labeled.contract.version,
    };
    const outcome = await tryReplay(contract, labeled, fulfiller, {
      ...label,
      answers,
      ...(options.judgment === undefined ? {} : { judgment: options.judgment }),
    });
    if (!outcome.replayable) {
      notReplayable.push({ ...of, reason: outcome.reason });
      continue;
    }
    const { unserved: _, ...replay } = outcome.replay;
    const runId = await freeRunId(ledger, `replay-${labeled.runId}-${labeled.reviewSeq}`);
    await ledger.appendAll(copied(replay.events, runId, population, of));
    const offer = replay.events.findLast((event) => event.type === "offer_made");
    if (offer === undefined) {
      runs.push({ runId, of, replay });
      continue;
    }
    // The copy keeps the order of the replay's events, so the offer keeps its seq there.
    const scored = (await ledger.append({
      type: "replay_scored",
      runId,
      at: options.at,
      by: { ...REPLAY_REVIEWER },
      offerSeq: offer.seq,
      fields: scoreFields(contract, labeled.acceptedValues ?? {}, replay, free),
    })) as StoredEventOf<"replay_scored">;
    runs.push({ runId, of, replay, scored });
  }

  const record = await ledger.recordReplay({
    type: "replayed",
    population,
    at: options.at,
    by: reviewerOf(options.by),
    contract: contractRef,
    fulfiller: { name, version, configHash },
    runs: runs.map(({ runId, of }) => ({ runId, of: { ...of } })),
    notReplayable,
  });
  return { record, runs };
}

/** The cases with accepted values, each checked to be this contract's, of this version or before. */
export function settledCases(
  contract: AnyContract,
  cases: readonly LabeledCase[],
): readonly LabeledCase[] {
  const seen = new Set<string>();
  for (const labeled of cases) {
    const named = `${labeled.runId}.${labeled.reviewSeq}`;
    if (labeled.contract.name !== contract.name || labeled.contract.version > contract.version) {
      throw new Error(
        `Case ${named} fills ${labeled.contract.name} version ${labeled.contract.version}, not ${contract.name} version ${contract.version} or earlier`,
      );
    }
    if (seen.has(named)) throw new Error(`Case ${named} is given twice`);
    seen.add(named);
  }
  const settled = cases.filter((labeled) => labeled.acceptedValues !== undefined);
  if (settled.length === 0) {
    throw new Error(
      `No case of ${contract.name} settled, so there are no accepted values to match`,
    );
  }
  return settled;
}

/**
 * The answers every run of the contract recorded in the ledger, under any version, by request
 * key: equal keys put the same questions to the same model about the same work.
 */
async function answersIn(
  ledger: Ledger,
  name: string,
): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>> {
  const answers = new Map<string, Readonly<Record<string, unknown>>>();
  for (const start of await ledger.runs()) {
    if (start.contract.name !== name) continue;
    for (const event of await ledger.events(start.runId)) {
      if (event.type === "judged" && event.result.ok && !answers.has(event.key)) {
        answers.set(event.key, event.result.answers);
      }
    }
  }
  return answers;
}

/**
 * The first id from `base` no run in the ledger has: a case replayed again, by this fulfiller or
 * another, gets a run of its own each time.
 */
async function freeRunId(ledger: Ledger, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if ((await ledger.events(candidate)).length === 0) return candidate;
  }
}

/**
 * A replay's events as the real ledger takes them: under the replay run's id, its start moved to
 * the replay population and marked with the case it fills again. They keep their times, so the
 * run starts when the case did, as it ran.
 */
function copied(
  events: readonly StoredEvent[],
  runId: string,
  population: string,
  of: ReplayedRun["of"],
): LedgerEvent[] {
  return events.map((stored) => {
    const { seq: _, ...event } = stored;
    if (event.type === "run_started") {
      return { ...event, runId, population, replayOf: { ...of } } as LedgerEvent;
    }
    return { ...event, runId } as LedgerEvent;
  });
}

function reviewerOf(by: string | Automated): Reviewer {
  return typeof by === "string" ? { kind: "person", name: by } : { ...by };
}

/** A replay with fields only a person can judge: those its case accepted no value for. */
export interface ReplayAwaiting {
  readonly runId: string;
  readonly population: string;
  readonly of: ReplayedRun["of"];
  /** The offer scored, whose values the person judges. */
  readonly offerSeq: number;
  /** Each new field, with the value the replay gave it, in contract order. */
  readonly fields: readonly { readonly field: string; readonly value: unknown }[];
}

/**
 * The replays waiting for a person, in the order they started: each whose latest automated
 * score has a new field and no person's score since. A replay with no new field needs no one.
 */
export async function replaysAwaiting(
  ledger: ReadonlyLedger,
  filter: { readonly population?: string } = {},
): Promise<ReplayAwaiting[]> {
  const waiting: ReplayAwaiting[] = [];
  for (const start of await ledger.runs(filter)) {
    if (start.replayOf === undefined) continue;
    const events = await ledger.events(start.runId);
    const automated = latestScore(events, "automated");
    if (automated === undefined) continue;
    const fresh = automated.fields.filter((score) => score.outcome === "new");
    const person = latestScore(events, "person");
    if (fresh.length === 0 || (person !== undefined && person.seq > automated.seq)) continue;
    const offer = events.find(
      (event): event is StoredEventOf<"offer_made"> =>
        event.type === "offer_made" && event.seq === automated.offerSeq,
    );
    waiting.push({
      runId: start.runId,
      population: start.population,
      of: { ...start.replayOf },
      offerSeq: automated.offerSeq,
      fields: fresh.map(({ field }) => ({ field, value: offer?.draft.values[field] })),
    });
  }
  return waiting;
}

export interface JudgeReplayInput {
  /** The person judging, by name: only a person judges a field no case accepted a value for. */
  readonly by: string;
  /** When, ISO 8601 with an offset. */
  readonly at: string;
  /** The new fields the person judges right, and those they judge wrong: every one, once. */
  readonly right: readonly string[];
  readonly wrong: readonly string[];
}

/**
 * Records a person's judgment of a replay's new fields, right or wrong, as a score of their
 * own beside the automated one. They judge exactly the fields the automated score found new:
 * every other field has an accepted value it was already scored against. A later judgment
 * stands in place of an earlier one.
 */
export async function judgeReplay(
  ledger: Ledger,
  runId: string,
  input: JudgeReplayInput,
): Promise<StoredEventOf<"replay_scored">> {
  const events = await ledger.events(runId);
  const [start] = events;
  if (start?.type !== "run_started") throw new Error(`There is no run "${runId}"`);
  if (start.replayOf === undefined) throw new Error(`Run "${runId}" isn't a replay`);
  const automated = latestScore(events, "automated");
  const fresh = (automated?.fields ?? [])
    .filter((score) => score.outcome === "new")
    .map((score) => score.field);
  if (automated === undefined || fresh.length === 0) {
    throw new Error(`Replay "${runId}" has no new field for a person to judge`);
  }
  const problems: string[] = [];
  const both = input.right.filter((field) => input.wrong.includes(field));
  if (both.length > 0) problems.push(`judged both right and wrong: ${both.join(", ")}`);
  const given = new Set([...input.right, ...input.wrong]);
  const notNew = [...given].filter((field) => !fresh.includes(field));
  if (notNew.length > 0) {
    problems.push(`not new in this replay, so already scored: ${notNew.join(", ")}`);
  }
  const unjudged = fresh.filter((field) => !given.has(field));
  if (unjudged.length > 0) problems.push(`not judged: ${unjudged.join(", ")}`);
  if (problems.length > 0) {
    throw new Error(`Replay "${runId}" can't be judged so: ${problems.join("; ")}`);
  }
  return (await ledger.append({
    type: "replay_scored",
    runId,
    at: input.at,
    by: { kind: "person", name: input.by },
    offerSeq: automated.offerSeq,
    fields: fresh.map((field) => ({
      field,
      outcome: input.right.includes(field) ? ("right" as const) : ("wrong" as const),
    })),
  })) as StoredEventOf<"replay_scored">;
}

/** A replay's latest score by an automated reviewer, or by a person. */
function latestScore(
  events: readonly StoredEvent[],
  kind: Reviewer["kind"],
): StoredEventOf<"replay_scored"> | undefined {
  return events.findLast(
    (event): event is StoredEventOf<"replay_scored"> =>
      event.type === "replay_scored" && event.by.kind === kind,
  );
}
