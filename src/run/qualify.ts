import {
  type AnyContract,
  canonicalJson,
  hashJson,
  isContract,
  judgedFields,
} from "../contract/index.ts";
import {
  type Automated,
  type LabeledCase,
  type Ledger,
  populationKey,
  type Qualification,
  type StoredFinding,
  type StoredQualification,
} from "../ledger/index.ts";
import { type AnyFulfiller, isFulfiller } from "./fulfiller.ts";
import { type Replay, type ReplayOptions, replayCase } from "./replay.ts";

export interface QualifyOptions extends ReplayOptions {
  /** Where the qualification is recorded, under the fulfiller's population. */
  readonly ledger: Ledger;
  /** When the replay ran, ISO 8601 with an offset. */
  readonly at: string;
  /** Who ran it: a person, by name, or an automated actor such as CI. */
  readonly by: string | Automated;
  /**
   * The fields with no one right value, or parts of a list's items as `items.task`: free text,
   * such as a letter, or a value with many right answers, such as a set of transfers that
   * settles everyone. One counts as reproduced when the fulfiller gives it and no blocker or
   * flag stands at it, from the checks or the judgment; a judged one needs the judgment's
   * answers too. Every other field must equal its accepted value. An extracted value is copied
   * from a source, so it has one right value and can't be named here.
   */
  readonly free?: readonly string[];
  /** The label the fulfiller's runs carry, which is part of its population's key. */
  readonly label?: string;
}

/**
 * Qualifies a fulfiller to take over a contract version: replays each labeled case whose review
 * settled through it, offline (see `replayCase`), and compares its values with the accepted
 * ones. A rejected case has no accepted values and doesn't count. The result is recorded in the
 * ledger under the fulfiller's population, each case it missed named with the fields that
 * differed or the error that left it none. A fulfiller started as a swap fills the contract only
 * while its latest qualification missed nothing.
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
  const free = freeRules(contract, options.free ?? []);
  const seen = new Set<string>();
  for (const labeled of cases) {
    const named = `${labeled.runId}.${labeled.reviewSeq}`;
    // A qualification is for one contract version, so a case from another can't count toward it.
    if (labeled.contract.name !== contract.name || labeled.contract.version !== contract.version) {
      throw new Error(
        `Case ${named} fills ${labeled.contract.name} version ${labeled.contract.version}, not ${contract.name} version ${contract.version}`,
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

  const misses: Qualification["misses"] = [];
  for (const labeled of settled) {
    const { runId, reviewSeq } = labeled;
    let replay: Replay;
    try {
      replay = await replayCase(contract, labeled, fulfiller, options);
    } catch (error) {
      misses.push({ runId, reviewSeq, fields: [], error: messageOf(error) });
      continue;
    }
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

interface FreeRules {
  /** Whole fields that are free. */
  readonly whole: ReadonlySet<string>;
  /** For a list, its free parts. */
  readonly parts: ReadonlyMap<string, ReadonlySet<string>>;
  /** Whether a missed field or part is one the judgment reads. */
  readonly judged: (path: string) => boolean;
}

function freeRules(contract: AnyContract, free: readonly string[]): FreeRules {
  const whole = new Set<string>();
  const parts = new Map<string, Set<string>>();
  for (const path of free) {
    const [field = "", part, ...rest] = path.split(".");
    const declared = contract.fields[field];
    if (declared === undefined || rest.length > 0) {
      throw new Error(`"${path}" is neither a field of ${contract.name} nor a part of its list`);
    }
    if (part === undefined) {
      const extracted =
        declared.kind === "list"
          ? Object.values(declared.parts).some((leaf) => leaf.kind === "extracted")
          : declared.kind === "extracted";
      if (extracted) {
        throw new Error(`"${path}" holds values copied from a source, so it can't be free`);
      }
      whole.add(field);
      continue;
    }
    const leaf = declared.kind === "list" ? declared.parts[part] : undefined;
    if (leaf === undefined) {
      throw new Error(`"${path}" is neither a field of ${contract.name} nor a part of its list`);
    }
    if (leaf.kind === "extracted") {
      throw new Error(`"${path}" holds values copied from a source, so it can't be free`);
    }
    parts.set(field, (parts.get(field) ?? new Set()).add(part));
  }
  const judged = new Set(judgedFields(contract));
  return { whole, parts, judged: (path) => judged.has(path.split(".")[0] ?? "") };
}

/**
 * The fields, or free parts as `items.task`, the replay didn't reproduce, in contract order: an
 * exact field whose value differs from the accepted one, as canonical JSON; a free one given
 * when the accepted values lack it or lacking when they have it, or with a blocker or flag
 * standing at it, or judged without answers.
 */
function differences(
  contract: AnyContract,
  accepted: Readonly<Record<string, unknown>>,
  replay: Replay,
  free: FreeRules,
): string[] {
  const values = replay.draft?.values ?? {};
  const objected = (at: (path: string) => boolean) =>
    replay.findings.some(
      (finding: StoredFinding) => finding.severity !== "info" && finding.path.some(at),
    );
  // A judged field reproduces only once the judgment has answered for the fulfiller's draft.
  const unjudged = (field: string) => free.judged(field) && !replay.judged;
  const missed: string[] = [];
  for (const field of Object.keys(contract.fields)) {
    const want = accepted[field];
    const got = values[field];
    if (free.whole.has(field)) {
      const stands = objected((path) => path === field || path.startsWith(`${field}.`));
      if ((want === undefined) !== (got === undefined) || stands || unjudged(field)) {
        missed.push(field);
      }
      continue;
    }
    const freeParts = free.parts.get(field);
    if (freeParts === undefined) {
      if (canonicalJson(want) !== canonicalJson(got)) missed.push(field);
      continue;
    }
    if (!sameItems(want, got, freeParts)) {
      missed.push(field);
      continue;
    }
    for (const part of [...freeParts].sort()) {
      // Field and part names are identifiers, so neither holds a pattern character.
      const inPart = new RegExp(`^${field}\\.\\d+\\.${part}(?:\\.|$)`);
      // A finding at the whole list may be about any part, the free ones included.
      if (objected((path) => path === field || inPart.test(path)) || unjudged(field)) {
        missed.push(`${field}.${part}`);
      }
    }
  }
  return missed;
}

/**
 * Two lists with the same items in the same order on every part but the free ones, and each free
 * part given on the same items.
 */
function sameItems(want: unknown, got: unknown, freeParts: ReadonlySet<string>): boolean {
  if (!Array.isArray(want) || !Array.isArray(got)) {
    return canonicalJson(want) === canonicalJson(got);
  }
  if (want.length !== got.length) return false;
  return want.every((item, index) => {
    const other = got[index];
    if (!isRecord(item) || !isRecord(other)) return canonicalJson(item) === canonicalJson(other);
    const keys = new Set([...Object.keys(item), ...Object.keys(other)]);
    return [...keys].every((key) =>
      freeParts.has(key)
        ? (item[key] === undefined) === (other[key] === undefined)
        : canonicalJson(item[key]) === canonicalJson(other[key]),
    );
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
