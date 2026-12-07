import {
  type AnyContract,
  type Citation,
  type Citations,
  canonicalJson,
  judgmentRequest,
  type RecordedFinding,
  type Source,
  type Validation,
} from "../contract/index.ts";
import type { LabeledCase } from "../ledger/index.ts";
import { validate } from "../validate/index.ts";
import { isAtOrInside, resolvePath } from "../validate/paths.ts";
import type { ListMatch } from "./format.ts";

/** Every source a case recorded: its lookup results and the text the agent supplied. */
function sourcesOf(labeled: LabeledCase): Source[] {
  return [
    ...labeled.lookups.flatMap(({ lookup, args, result }): Source[] =>
      result.ok
        ? [{ id: result.sourceId, kind: "lookup", lookup, args, content: result.content }]
        : [],
    ),
    ...labeled.supplied.map(
      ({ sourceId, content }): Source => ({ id: sourceId, kind: "supplied", content }),
    ),
  ];
}

/**
 * Where judging a case again finds its judgment's answers: those recorded for a request's key,
 * from the ledger's judged events or a committed cache. Replay never calls a model.
 */
export interface JudgeCaseOptions {
  readonly answers?: (key: string) => Readonly<Record<string, unknown>> | undefined;
}

/**
 * A case judged again: its validation, and whether a judgment it needed had no answers. An
 * unanswered case was judged by its checks alone, so it says nothing about the contract's
 * whole rules and isn't counted.
 */
export interface JudgedCase extends Validation {
  readonly unanswered: boolean;
}

/**
 * A case's offer judged again by the contract as it stands now, against the context the case
 * recorded: its input, its start, its lookup results and the text the agent supplied, and the
 * answers recorded for its judgment, if it has one. The same case under the same checks and
 * answers always gives the same validation, so a change in the result means a check changed.
 */
export function judgeCase(
  contract: AnyContract,
  labeled: LabeledCase,
  options: JudgeCaseOptions = {},
): JudgedCase {
  if (labeled.contract.name !== contract.name) {
    throw new Error(
      `Case ${labeled.runId}.${labeled.reviewSeq} fills ${labeled.contract.name}, not ${contract.name}`,
    );
  }
  const offer = { values: labeled.agentValues, citations: labeled.agentCitations };
  const run = {
    input: contract.input.parse(labeled.input),
    startedAt: labeled.startedAt,
    sources: sourcesOf(labeled),
  };
  const checked = validate(contract, offer, run);
  // The judgment reads only a complete offer nothing blocked, as it does at a submit.
  const judging =
    contract.judgment !== undefined &&
    checked.missing.length === 0 &&
    !checked.findings.some((finding) => finding.severity === "blocker");
  if (!judging) return { ...checked, unanswered: false };
  const answers = options.answers?.(judgmentRequest(contract, offer, run).key);
  if (answers === undefined) return { ...checked, unanswered: true };
  return { ...validate(contract, offer, { ...run, answers }), unanswered: false };
}

/**
 * The four cells an agent-eval case falls in: whether the checks passed the agent's offer, and
 * whether its values were right. Wrong but valid is the one that matters, since it's what the
 * checks can't tell from right.
 */
export type Cell = "good" | "wrong_but_valid" | "false_alarm" | "caught";

/** What an input leaves unscored, and how its lists' items pair with the right ones. */
export interface ScoreOptions {
  /** Parts of a scored list's items left unscored, as `items.task`. */
  readonly unscoredParts?: readonly string[];
  /** How each named list's items pair with the right ones; see `listMatchSchema`. */
  readonly match?: Readonly<Record<string, ListMatch>>;
  /**
   * The judgment's answers by request key, so its findings count as the run's did; without
   * them a judged case is scored on its checks alone.
   */
  readonly answers?: JudgeCaseOptions["answers"];
}

export interface CaseScore {
  readonly cell: Cell;
  /**
   * No blocker or flag fired at a scored field, and no scored field was missing. Info findings
   * don't object, and neither do findings only at unscored fields: the cell is about the fields
   * whose right values are known.
   */
  readonly checksPass: boolean;
  /** Every scored field matched its right value. */
  readonly valueRight: boolean;
  /** Scored fields that were wrong or missing, in name order. */
  readonly wrongFields: readonly string[];
  /**
   * Fields with no right value to score against, such as a letter no one can know word for
   * word, in name order. They count neither as right nor as wrong.
   */
  readonly unscored: readonly string[];
  /** The blockers and flags at scored fields or outside every field: what objected, for the cell. */
  readonly objections: readonly RecordedFinding[];
  /**
   * The blockers and flags that fired only at unscored fields. They don't touch the cell, since
   * nothing says whether they were warranted, but they're kept so those checks still show
   * their work.
   */
  readonly unscoredObjections: readonly RecordedFinding[];
  /** Every field the offer left out, scored or not. */
  readonly missing: readonly string[];
}

/**
 * Scores a case's agent offer against the values known to be right for its input. The fields in
 * `right` are scored; every other field of the contract is unscored and doesn't touch the cell.
 * A list with unscored parts, or with a `match` rule, is scored without regard to order: its
 * items are paired with the right items, and compared on their scored parts.
 */
export function scoreCase(
  contract: AnyContract,
  labeled: LabeledCase,
  right: Readonly<Record<string, unknown>>,
  options: ScoreOptions = {},
): CaseScore {
  const validation = judgeCase(
    contract,
    labeled,
    options.answers === undefined ? {} : { answers: options.answers },
  );
  const rules = rulesOf(contract, right, options);
  const objections: RecordedFinding[] = [];
  const unscoredObjections: RecordedFinding[] = [];
  for (const finding of validation.findings) {
    if (finding.severity === "info") continue;
    (finding.path.some(rules.objects) ? objections : unscoredObjections).push(finding);
  }
  const checksPass =
    objections.length === 0 && !validation.missing.some((field) => rules.scored.has(field));
  const wrongFields = wrongOf(
    rules,
    { values: labeled.agentValues, citations: labeled.agentCitations },
    sourcesOf(labeled),
    right,
  );
  const valueRight = wrongFields.length === 0;
  const cell: Cell = checksPass
    ? valueRight
      ? "good"
      : "wrong_but_valid"
    : valueRight
      ? "false_alarm"
      : "caught";
  return {
    cell,
    checksPass,
    valueRight,
    wrongFields,
    unscored: rules.unscored,
    objections,
    unscoredObjections,
    missing: validation.missing,
  };
}

/**
 * The scored fields an offer gets wrong, by the rule `scoreCase` scores with, in name order: for
 * a reviewer that holds the offer and its sources rather than a recorded case.
 */
export function wrongFieldsOf(
  contract: AnyContract,
  offer: { readonly values: Readonly<Record<string, unknown>>; readonly citations: Citations },
  sources: readonly Source[],
  right: Readonly<Record<string, unknown>>,
  options: ScoreOptions = {},
): string[] {
  return wrongOf(rulesOf(contract, right, options), offer, sources, right);
}

interface ListRule {
  /** The parts paired items are compared on. */
  readonly parts: readonly string[];
  readonly match?: ListMatch;
}

interface Rules {
  readonly scored: ReadonlySet<string>;
  readonly unscored: readonly string[];
  readonly isScored: (path: string) => boolean;
  /**
   * Whether a finding at this path objects for the cell: at a scored field, or outside every
   * field, as a value offered under a name the contract doesn't have, which is about the whole
   * offer. Only a field with no right value excuses a finding.
   */
  readonly objects: (path: string) => boolean;
  /** The scored lists whose items are paired rather than compared in order. */
  readonly lists: ReadonlyMap<string, ListRule>;
}

/** The input's scoring rules, refusing a part or a match the contract's lists can't have. */
function rulesOf(
  contract: AnyContract,
  right: Readonly<Record<string, unknown>>,
  { unscoredParts = [], match = {} }: ScoreOptions,
): Rules {
  const fields = Object.keys(contract.fields);
  const scored = new Set(fields.filter((field) => Object.hasOwn(right, field)));
  const listOf = (field: string, what: string) => {
    const declared = contract.fields[field];
    if (declared?.kind !== "list") {
      throw new Error(`${what} names ${field}, which isn't a list field of ${contract.name}`);
    }
    if (!scored.has(field)) {
      throw new Error(`${what} names ${field}, which the right values don't score`);
    }
    return declared;
  };

  const unscoredOf = new Map<string, Set<string>>();
  for (const path of unscoredParts) {
    const [field = "", part, ...rest] = path.split(".");
    const declared = contract.fields[field];
    if (
      part === undefined ||
      rest.length > 0 ||
      declared?.kind !== "list" ||
      !Object.hasOwn(declared.parts, part)
    ) {
      throw new Error(`"${path}" isn't a part of a list field of ${contract.name}`);
    }
    listOf(field, `"${path}"`);
    unscoredOf.set(field, (unscoredOf.get(field) ?? new Set()).add(part));
  }

  const lists = new Map<string, ListRule>();
  for (const field of new Set([...unscoredOf.keys(), ...Object.keys(match)])) {
    const declared = listOf(field, `The match for ${field}`);
    const unscored = unscoredOf.get(field) ?? new Set();
    const rule = match[field];
    if (rule !== undefined) {
      if (!Object.hasOwn(declared.parts, rule.part)) {
        throw new Error(`${field} pairs by "${rule.part}", which isn't one of its parts`);
      }
      if (rule.by === "part" && unscored.has(rule.part)) {
        throw new Error(`${field} pairs by "${rule.part}", which is unscored`);
      }
      if (rule.by === "cited") {
        const items = right[field];
        (Array.isArray(items) ? items : []).forEach((item, index) => {
          if (spansOf(item).length === 0) {
            throw new Error(`Right ${field}.${index} names no places in "at" to pair by`);
          }
        });
      }
    }
    // A cited part pairs the items, so comparing it word for word as well would undo the rule.
    const parts = Object.keys(declared.parts).filter(
      (part) => !unscored.has(part) && !(rule?.by === "cited" && part === rule.part),
    );
    lists.set(field, rule === undefined ? { parts } : { parts, match: rule });
  }

  const isScored = (path: string) => {
    const [field = "", , part] = path.split(".");
    return scored.has(field) && !(part !== undefined && unscoredOf.get(field)?.has(part));
  };
  const objects = (path: string) =>
    !Object.hasOwn(contract.fields, path.split(".")[0] ?? "") || isScored(path);
  const unscored = [...fields.filter((field) => !scored.has(field)), ...unscoredParts].sort();
  return { scored, unscored, isScored, objects, lists };
}

function wrongOf(
  rules: Rules,
  offer: { readonly values: Readonly<Record<string, unknown>>; readonly citations: Citations },
  sources: readonly Source[],
  right: Readonly<Record<string, unknown>>,
): string[] {
  return [...rules.scored]
    .filter((field) => {
      if (!Object.hasOwn(offer.values, field)) return true;
      const list = rules.lists.get(field);
      return list === undefined
        ? canonicalJson(offer.values[field]) !== canonicalJson(right[field])
        : !paired(field, offer.values[field], right[field], list, offer.citations, sources);
    })
    .sort();
}

/**
 * Whether every item pairs with exactly one right item, by the list's match rule, holding the
 * same scored parts. Pairing is a matching, not a first fit, so two items that could each pair
 * with the same right item don't hide a right item left over.
 */
function paired(
  field: string,
  agent: unknown,
  right: unknown,
  rule: ListRule,
  citations: Citations,
  sources: readonly Source[],
): boolean {
  if (!Array.isArray(agent) || !Array.isArray(right) || agent.length !== right.length) {
    return false;
  }
  const project = (item: unknown) =>
    canonicalJson(
      isRecord(item)
        ? Object.fromEntries(
            rule.parts
              .filter((part) => Object.hasOwn(item, part))
              .map((part) => [part, item[part]]),
          )
        : item,
    );
  const match = rule.match;
  const pairs = (i: number, j: number): boolean => {
    const [mine, theirs] = [agent[i], right[j]];
    if (project(mine) !== project(theirs)) return false;
    if (match === undefined) return true;
    const value = isRecord(mine) ? mine[match.part] : undefined;
    if (match.by === "part") {
      return canonicalJson(value) === canonicalJson(isRecord(theirs) ? theirs[match.part] : null);
    }
    return citesWithin(
      citations[`${field}.${i}.${match.part}`] ?? [],
      spansOf(theirs),
      value,
      sources,
      match.lookup,
    );
  };
  return perfectMatching(agent.length, pairs);
}

/**
 * Whether one of a part's citations points at or inside one of the places, in a source a call
 * to `lookup` returned, and the place it points at holds the part's value: the quote really is
 * in the line it says it's from, and that line is one the right item names.
 */
function citesWithin(
  citations: readonly Citation[],
  spans: readonly string[],
  value: unknown,
  sources: readonly Source[],
  lookup: string,
): boolean {
  if (typeof value !== "string" || value === "") return false;
  return citations.some(({ source, at }) => {
    if (at === undefined || !spans.some((span) => isAtOrInside(at, span))) return false;
    const cited = sources.find((candidate) => candidate.id === source);
    if (cited?.kind !== "lookup" || cited.lookup !== lookup) return false;
    const node = resolvePath(cited.content, at);
    return node.found && holds(node.value, value);
  });
}

function holds(node: unknown, value: string): boolean {
  if (typeof node === "string") return node.includes(value);
  if (Array.isArray(node)) return node.some((inner) => holds(inner, value));
  return isRecord(node) && Object.values(node).some((inner) => holds(inner, value));
}

/** The places a right item names to pair by, in its `at`. */
function spansOf(item: unknown): string[] {
  const at = isRecord(item) ? item.at : undefined;
  return Array.isArray(at) ? at.filter((span) => typeof span === "string" && span !== "") : [];
}

/** Whether n items pair one to one with n right items, by augmenting paths. */
function perfectMatching(n: number, pairs: (i: number, j: number) => boolean): boolean {
  const pairedWith: (number | undefined)[] = Array.from({ length: n }, () => undefined);
  const assign = (i: number, seen: boolean[]): boolean => {
    for (let j = 0; j < n; j++) {
      if (seen[j] === true || !pairs(i, j)) continue;
      seen[j] = true;
      const other = pairedWith[j];
      if (other === undefined || assign(other, seen)) {
        pairedWith[j] = i;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < n; i++) {
    if (
      !assign(
        i,
        Array.from({ length: n }, () => false),
      )
    )
      return false;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
