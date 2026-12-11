import { type AnyContract, hashJson, isContract } from "../contract/index.ts";
import {
  type Automated,
  type LabeledCase,
  type Ledger,
  populationKey,
  type Qualification,
  type StoredQualification,
} from "../ledger/index.ts";
import { type AnyFulfiller, isFulfiller } from "./fulfiller.ts";
import { type ReplayOptions, tryReplay } from "./replay.ts";
import { settledCases } from "./replays.ts";
import { differences, freeRules } from "./score.ts";

export interface QualifyOptions extends ReplayOptions {
  /** Where the qualification is recorded, under the fulfiller's population. */
  readonly ledger: Ledger;
  /** When the replay ran, ISO 8601 with an offset. */
  readonly at: string;
  /** Who ran it: a person, by name, or an automated actor such as CI. */
  readonly by: string | Automated;
  /**
   * The fields compared by the checks rather than value for value, in place of the contract's
   * own `free`. One counts as reproduced when the fulfiller gives it and no blocker or flag
   * stands at it, from the checks or the judgment; a judged one needs the judgment's answers
   * too. Every other field must equal its accepted value. An extracted value is copied from a
   * source, so it has one right value and can't be named here.
   */
  readonly free?: readonly string[];
  /** The label the fulfiller's runs carry, which is part of its population's key. */
  readonly label?: string;
}

/**
 * Qualifies a fulfiller to take over a contract version: replays each labeled case whose review
 * settled through it, offline, under this version (see `tryReplay`), and compares its values
 * with the accepted ones. The cases may be this version's or an earlier one's. A rejected case
 * has no accepted values and doesn't count. The result is recorded in the ledger under the
 * fulfiller's population, each case it missed named with the fields that differed or the error
 * that left it none. A case replay can't fill counts as a miss, its reason the error: a swap
 * must reproduce every case, and one it can't be shown to reproduce isn't reproduced. A
 * fulfiller started as a swap fills the contract only while its latest qualification missed
 * nothing.
 */
export async function qualify(
  contract: AnyContract,
  cases: readonly LabeledCase[],
  fulfiller: AnyFulfiller,
  options: QualifyOptions,
): Promise<StoredQualification> {
  if (!isContract(contract)) throw new Error("qualify needs a contract made by defineContract.");
  if (!isFulfiller(fulfiller)) {
    throw new Error("qualify needs a fulfiller made by defineFulfiller.");
  }
  const free = freeRules(contract, options.free ?? contract.free ?? []);
  const settled = settledCases(contract, cases);

  const misses: Qualification["misses"] = [];
  for (const labeled of settled) {
    const { runId, reviewSeq } = labeled;
    const outcome = await tryReplay(contract, labeled, fulfiller, {
      ...(options.answers === undefined ? {} : { answers: options.answers }),
      ...(options.judgment === undefined ? {} : { judgment: options.judgment }),
      ...(options.label === undefined ? {} : { label: options.label }),
    });
    if (!outcome.replayable) {
      misses.push({ runId, reviewSeq, fields: [], error: outcome.reason });
      continue;
    }
    const { replay } = outcome;
    if (replay.error !== undefined) {
      misses.push({ runId, reviewSeq, fields: [], error: replay.error });
      continue;
    }
    if (replay.draft === undefined) {
      misses.push({ runId, reviewSeq, fields: [], error: "The fulfiller made no offer" });
      continue;
    }
    const fields = differences(contract, labeled.acceptedValues ?? {}, replay, free);
    if (fields.length === 0) continue;
    const judgmentMissed = replay.judgmentError !== undefined && fields.some(free.judged);
    misses.push({
      runId,
      reviewSeq,
      fields,
      ...(judgmentMissed ? { error: `The judgment had no answers: ${replay.judgmentError}` } : {}),
    });
  }

  const { name, version, configHash } = fulfiller.identity;
  const contractRef = { name: contract.name, version: contract.version };
  return options.ledger.qualify({
    type: "qualified",
    population: populationKey({
      contract: contractRef,
      fulfiller: { name, version, configHash },
      ...(options.label === undefined ? {} : { label: options.label }),
    }),
    at: options.at,
    by: typeof options.by === "string" ? { kind: "person", name: options.by } : { ...options.by },
    contract: contractRef,
    fulfiller: { name, version, configHash },
    cases: { count: settled.length, hash: caseSetHash(settled) },
    reproduced: settled.length - misses.length,
    misses,
  });
}

/** Which cases, by run id and review seq, in an order that doesn't depend on how they came. */
function caseSetHash(cases: readonly LabeledCase[]): string {
  const names = cases
    .map(({ runId, reviewSeq }) => ({ runId, reviewSeq }))
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : a.reviewSeq - b.reviewSeq));
  return hashJson(names);
}
