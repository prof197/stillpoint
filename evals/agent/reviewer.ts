import {
  type AgentEvalInput,
  type AnyContract,
  type Citation,
  canonicalJson,
  type Draft,
  EMPTY_DRAFT,
  mergeOffer,
  type RecordedFinding,
  type ReviewApi,
  type Source,
  type StoredEvent,
  validate,
} from "stillpoint";

/**
 * The automated reviewer: it reviews each finished agent-eval run against the input's known
 * right values, the way a person would against what they know, and the ledger labels its review
 * as automated, never as a person's. It approves a run whose scored values are right, by the rule
 * `scoreCase` scores with, and otherwise corrects the wrong ones to their right values.
 */

export const REVIEWER = { kind: "automated", name: "known-values" } as const;

export interface KnownValues {
  /** The fields scored exactly, with their right values. */
  readonly right: AgentEvalInput["right"];
  /** Parts of a scored list's items left unscored, as `items.task`. */
  readonly unscoredParts?: readonly string[];
}

export interface Reviewed {
  readonly action: "approve" | "correct";
  /** The `reviewed` event's seq, which names the run's case. */
  readonly reviewSeq: number;
}

/**
 * The scored fields that aren't right, by scoreCase's rule: each field `right` holds must be
 * there and equal it, and a list with unscored parts must hold the same items on its other
 * parts, in any order. Every other field is unscored, neither right nor wrong.
 */
export function wrongFields(
  values: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
  unscoredParts: readonly string[] = [],
): string[] {
  const parts = partsByField(unscoredParts);
  return Object.keys(right)
    .filter((field) => {
      if (!Object.hasOwn(values, field)) return true;
      const unscored = parts.get(field);
      return unscored === undefined
        ? canonicalJson(values[field]) !== canonicalJson(right[field])
        : !sameItems(values[field], right[field], unscored);
    })
    .sort();
}

/** Whether a finding's path is one the input scores: a scored field, not an unscored part. */
export function isScoredPath(
  path: string,
  right: Readonly<Record<string, unknown>>,
  unscoredParts: readonly string[] = [],
): boolean {
  const [field = "", , part] = path.split(".");
  if (!Object.hasOwn(right, field)) return false;
  return part === undefined || !partsByField(unscoredParts).get(field)?.has(part);
}

/**
 * A verdict on each flag the reviewed draft raised at a scored path: right when a field it
 * flags is wrong, wrong otherwise, since a flag on right values sent work to a person for
 * nothing. A flag only at unscored fields or parts gets none: with no right value to hold it
 * to, the reviewer can't say whether it was warranted, and a guessed verdict would mislead the
 * stats.
 */
export function verdictsOn(
  findings: readonly RecordedFinding[],
  known: KnownValues,
  wrong: readonly string[],
): { checkId: string; path: string[]; verdict: "right" | "wrong" }[] {
  const seen = new Set<string>();
  const scored = (path: string) => isScoredPath(path, known.right, known.unscoredParts);
  return findings
    .filter((finding) => finding.severity === "flag")
    .filter((finding) => finding.path.some(scored))
    .flatMap((finding) => {
      const key = JSON.stringify([finding.checkId, ...finding.path]);
      if (seen.has(key)) return [];
      seen.add(key);
      const flagsWrong = finding.path.some((path) => scored(path) && wrong.includes(fieldOf(path)));
      return [
        {
          checkId: finding.checkId,
          path: [...finding.path],
          verdict: flagsWrong ? "right" : "wrong",
        } as const,
      ];
    });
}

function partsByField(unscoredParts: readonly string[]): Map<string, Set<string>> {
  const parts = new Map<string, Set<string>>();
  for (const path of unscoredParts) {
    const [field = "", part = ""] = path.split(".");
    parts.set(field, (parts.get(field) ?? new Set()).add(part));
  }
  return parts;
}

/** Two lists hold the same items, each without the unscored parts, in any order. */
function sameItems(agent: unknown, right: unknown, unscored: ReadonlySet<string>): boolean {
  if (!Array.isArray(agent) || !Array.isArray(right)) return false;
  const project = (items: readonly unknown[]) =>
    items
      .map((item) =>
        canonicalJson(
          item !== null && typeof item === "object" && !Array.isArray(item)
            ? Object.fromEntries(Object.entries(item).filter(([part]) => !unscored.has(part)))
            : item,
        ),
      )
      .sort();
  return canonicalJson(project(agent)) === canonicalJson(project(right));
}

/** Reviews one run waiting for review, and returns what it did. */
export async function reviewRun(
  api: ReviewApi,
  contract: AnyContract,
  runId: string,
  known: KnownValues,
): Promise<Reviewed> {
  const detail = await api.show(runId);
  if (detail.view.status !== "review") {
    throw new Error(`Run ${runId} is ${detail.view.status}, not waiting for review`);
  }
  const history = detail.history;
  const draft: Draft = detail.draft ?? EMPTY_DRAFT;
  const offer = latestOffer(history);
  const findings = offer?.validation.findings ?? [];
  const missing = offer?.validation.missing ?? Object.keys(contract.fields);
  const wrong = wrongFields(draft.values, known.right, known.unscoredParts);
  const verdicts = verdictsOn(findings, known, wrong);
  const stands = findings.some((finding) => finding.severity === "blocker") || missing.length > 0;

  if (wrong.length === 0 && !stands && detail.offerSeq !== undefined) {
    await api.approve(runId, { by: REVIEWER, offerSeq: detail.offerSeq, verdicts });
    return { action: "approve", reviewSeq: lastReviewSeq(await api.show(runId)) };
  }

  // Fields to correct: each wrong field the input knows, and each right field a blocker stands
  // on, which a correction re-cites so a bad citation doesn't keep right values from settling.
  const blocked = new Set(
    findings
      .filter((finding) => finding.severity === "blocker")
      .flatMap((finding) => finding.path.map(fieldOf)),
  );
  const fields = Object.keys(contract.fields).filter(
    (field) =>
      Object.hasOwn(known.right, field) &&
      (wrong.includes(field) || (blocked.has(field) && Object.hasOwn(draft.values, field))),
  );
  const values: AgentEvalInput["right"] = {};
  for (const field of fields) {
    const value = known.right[field];
    if (value !== undefined) values[field] = value;
  }
  const sources = sourcesOf(history);
  const citations = citeValues(contract, values, sources);

  // Judged here first, the way the loop will judge it, so an override says what it settles over.
  const run = {
    input: contract.input.parse(startOf(history).input),
    startedAt: startOf(history).at,
    sources,
  };
  const after = validate(contract, mergeOffer(draft, { values, citations }), run);
  const standing = [
    ...after.findings.filter((finding) => finding.severity === "blocker").map((f) => f.checkId),
    ...after.missing.map((field) => `missing ${field}`),
  ];
  const override =
    standing.length === 0
      ? undefined
      : {
          reason: `The input's known right values settle this run over ${[...new Set(standing)].join(", ")}; an unscored field, which no input knows, is left as the agent wrote it, or missing.`,
        };
  const result = await api.correct(runId, {
    by: REVIEWER,
    values,
    citations,
    verdicts,
    ...(override === undefined ? {} : { override }),
  });
  if (result.status !== "settled") {
    throw new Error(`Run ${runId}: the correction left it ${result.status}`);
  }
  return { action: "correct", reviewSeq: lastReviewSeq(await api.show(runId)) };
}

/**
 * Citations for values a review writes: each extracted value cites the place in a recorded
 * lookup result it was copied from, found by searching the run's results, and each derived
 * value cites every lookup result the run recorded. A list item's extracted parts are matched
 * together first, to one object holding them all, so a quantity cites its own line rather than
 * the first line with the same number.
 */
export function citeValues(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  sources: readonly Source[],
): Record<string, Citation[]> {
  const lookups = sources.filter(
    (source): source is Extract<Source, { kind: "lookup" }> => source.kind === "lookup",
  );
  const all = lookups.map((source) => ({ source: source.id }));
  const citations: Record<string, Citation[]> = {};
  for (const [name, value] of Object.entries(values)) {
    const field = contract.fields[name];
    if (field === undefined) continue;
    if (field.kind !== "list") {
      const found = field.kind === "extracted" ? findValue(lookups, value) : undefined;
      if (found !== undefined) citations[name] = [found];
      else if (field.kind === "derived" && all.length > 0) citations[name] = all;
      continue;
    }
    if (!Array.isArray(value)) continue;
    const extractedParts = Object.entries(field.parts)
      .filter(([, part]) => part.kind === "extracted")
      .map(([part]) => part);
    const derivedParts = Object.entries(field.parts)
      .filter(([, part]) => part.kind === "derived")
      .map(([part]) => part);
    if (derivedParts.length > 0 && all.length > 0) citations[name] = all;
    value.forEach((item: unknown, index) => {
      if (typeof item !== "object" || item === null) return;
      const parts = item as Record<string, unknown>;
      const present = extractedParts.filter((part) => Object.hasOwn(parts, part));
      const whole = findObject(
        lookups,
        present.map((part) => [part, parts[part]] as const),
      );
      for (const part of present) {
        const found =
          whole === undefined
            ? findValue(lookups, parts[part])
            : { source: whole.source, at: join(whole.at, part) };
        if (found !== undefined) citations[`${name}.${index}.${part}`] = [found];
      }
    });
  }
  return citations;
}

type LookupSource = Extract<Source, { kind: "lookup" }>;

/** The first place a value sits in the results: equal to it, or else text containing it. */
function findValue(lookups: readonly LookupSource[], value: unknown): Citation | undefined {
  const wanted = canonicalJson(value);
  for (const exact of [true, false]) {
    for (const source of lookups) {
      for (const [at, node] of walk(source.content, "")) {
        if (at === "") continue;
        const hit = exact
          ? canonicalJson(node) === wanted
          : typeof node === "string" &&
            (typeof value === "string" || typeof value === "number") &&
            node.includes(String(value));
        if (hit) return { source: source.id, at };
      }
    }
  }
  return undefined;
}

/** The first object in the results holding every given part with an equal value. */
function findObject(
  lookups: readonly LookupSource[],
  parts: readonly (readonly [string, unknown])[],
): { source: string; at: string } | undefined {
  if (parts.length === 0) return undefined;
  for (const source of lookups) {
    for (const [at, node] of walk(source.content, "")) {
      if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
      const record = node as Record<string, unknown>;
      if (parts.every(([part, value]) => canonicalJson(record[part]) === canonicalJson(value))) {
        return { source: source.id, at };
      }
    }
  }
  return undefined;
}

/** Every node of a JSON value with its dotted path, parents before children. */
function* walk(node: unknown, at: string): Generator<[string, unknown]> {
  yield [at, node];
  if (Array.isArray(node)) {
    for (const [index, child] of node.entries()) yield* walk(child, join(at, String(index)));
  } else if (typeof node === "object" && node !== null) {
    for (const [key, child] of Object.entries(node)) yield* walk(child, join(at, key));
  }
}

function join(at: string, key: string): string {
  return at === "" ? key : `${at}.${key}`;
}

/** The sources a run recorded before its review: lookup results and supplied text. */
export function sourcesOf(history: readonly StoredEvent[]): Source[] {
  return history.flatMap((event): Source[] => {
    if (event.type === "lookup_called" && event.result.ok) {
      return [
        {
          id: event.result.sourceId,
          kind: "lookup",
          lookup: event.lookup,
          args: event.args,
          content: event.result.content,
        },
      ];
    }
    if (event.type === "offer_made") {
      return event.supplied.map(({ sourceId, content }) => ({
        id: sourceId,
        kind: "supplied",
        content,
      }));
    }
    return [];
  });
}

function startOf(history: readonly StoredEvent[]) {
  const [start] = history;
  if (start?.type !== "run_started") throw new Error("A run's history starts with its start");
  return start;
}

function latestOffer(history: readonly StoredEvent[]) {
  return history.findLast(
    (event): event is Extract<StoredEvent, { type: "offer_made" }> => event.type === "offer_made",
  );
}

function lastReviewSeq(detail: { readonly history: readonly StoredEvent[] }): number {
  const review = detail.history.findLast((event) => event.type === "reviewed");
  if (review === undefined) throw new Error("The review left no reviewed event");
  return review.seq;
}

function fieldOf(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}
