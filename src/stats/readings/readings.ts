import { type AnyContract, canonicalJson, type Field } from "../../contract/index.ts";
import type {
  LabeledCase,
  ReadonlyLedger,
  StoredEvent,
  StoredEventOf,
} from "../../ledger/index.ts";
import type { Rate } from "../types.ts";
import { correctedRate, spotChecksOf } from "./spot.ts";
import {
  type CountAndShare,
  DEFAULT_READING_THRESHOLDS,
  type PopulationReadings,
  type Reading,
  type ReadingsOptions,
  type ReadingsReport,
  type ReadingThresholds,
  type UnreadReading,
} from "./types.ts";

interface RunHistory {
  readonly runId: string;
  readonly events: readonly StoredEvent[];
}

type Review = StoredEventOf<"reviewed">;
type OfferMade = StoredEventOf<"offer_made">;

/**
 * The readings for each population, from a view of the ledger that can only read: a reading
 * suggests where a person might change a contract, and nothing here can record anything.
 * Only people's reviews count. An automated reviewer labels runs against right values it was
 * given, so its corrections say what the agent got wrong, not what the contract lacks, and its
 * verdicts and overrides aren't a person's judgment of a check.
 */
export async function readingsOf(
  ledger: ReadonlyLedger,
  options: ReadingsOptions,
): Promise<ReadingsReport> {
  if (Number.isNaN(Date.parse(options.at))) {
    throw new Error(`"${options.at}" isn't an ISO 8601 instant`);
  }
  const thresholds = { ...DEFAULT_READING_THRESHOLDS, ...options.thresholds };
  const filter = options.population === undefined ? {} : { population: options.population };
  const starts = await ledger.runs(filter);
  const casesByRun = Map.groupBy(await ledger.cases(filter), (labeled) => labeled.runId);

  const populations: PopulationReadings[] = [];
  for (const [population, runStarts] of Map.groupBy(starts, (start) => start.population)) {
    const runs = await Promise.all(
      runStarts.map(
        async (start): Promise<RunHistory> => ({
          runId: start.runId,
          events: await ledger.events(start.runId),
        }),
      ),
    );
    const cases = runs
      .flatMap((run) => casesByRun.get(run.runId) ?? [])
      .filter((labeled) => labeled.reviewer.kind === "person");
    const first = runStarts[0]?.contract;
    const contract = options.contracts?.find(
      (candidate) => candidate.name === first?.name && candidate.version === first?.version,
    );
    const unread: UnreadReading[] = [];
    const found: Reading[] = [];
    if (contract === undefined) {
      const named = first === undefined ? "its contract" : `${first.name}@${first.version}`;
      unread.push({
        kind: "uncovered_field",
        reason:
          options.contracts === undefined || options.contracts.length === 0
            ? `No contracts were given, so which fields no check covers can't be worked out; give ${named}.`
            : `${named} isn't among the contracts given, so which fields no check covers can't be worked out.`,
      });
    } else {
      found.push(...uncoveredFields(population, contract, cases, thresholds.uncoveredField));
    }
    found.push(
      ...uncitedCorrections(population, runs, thresholds.uncitedCorrection),
      ...wrongFlags(population, cases, thresholds.wrongFlag),
      ...overriddenBlockers(population, runs, thresholds.overriddenBlocker),
      ...risingSpotChecks(population, runs, casesByRun, thresholds.risingSpotChecks),
    );
    populations.push({ population, found, unread });
  }
  return { at: options.at, populations };
}

/**
 * Fields no check covers that people correct often. A correction is counted the way the stats
 * table counts a field's, over a person's settling reviews of an agent offer, so the reading's
 * figures are the ones its field row shows.
 */
function uncoveredFields(
  population: string,
  contract: AnyContract,
  cases: readonly LabeledCase[],
  threshold: CountAndShare,
): Reading[] {
  const settling = cases.filter(
    (labeled) =>
      labeled.action !== "reject" &&
      labeled.acceptedValues !== undefined &&
      labeled.agentOfferSeq !== undefined,
  );
  return unchecked(contract).flatMap((field): Reading[] => {
    const reviewing = settling.filter(
      (labeled) =>
        Object.hasOwn(labeled.agentValues, field) ||
        Object.hasOwn(labeled.acceptedValues ?? {}, field),
    );
    const corrected = reviewing.filter((labeled) => labeled.changedFields.includes(field));
    const rate = { count: corrected.length, of: reviewing.length };
    if (!reaches(rate, threshold)) return [];
    return [
      {
        kind: "uncovered_field",
        population,
        field,
        corrected: rate,
        runIds: distinct(corrected.map((labeled) => labeled.runId)),
      },
    ];
  });
}

/**
 * The contract's fields no check covers, in contract order, by the rule `coverage` in
 * src/validate declares: extracted_matches_source covers a field holding an extracted value,
 * and a contract check covers the fields it names. The citation checks don't count, since they
 * only ask that something is cited. Stats may import only the contract and the ledger, so the
 * rule is stated again here rather than imported.
 */
function unchecked(contract: AnyContract): string[] {
  return Object.entries(contract.fields)
    .filter(
      ([name, field]) =>
        !holdsExtracted(field) && !contract.checks.some((check) => check.covers.includes(name)),
    )
    .map(([name]) => name);
}

function holdsExtracted(field: Field): boolean {
  return field.kind === "list"
    ? Object.values(field.parts).some((part) => part.kind === "extracted")
    : field.kind === "extracted";
}

/**
 * Fields whose corrections mostly cite no recorded lookup result: no citation at or under the
 * field, or only text supplied with an offer. Then the fact the person used came from outside
 * what the contract's lookups serve. Counted per run, so a person correcting a field twice in
 * one run (a correction left blocked, then another) counts once, uncited if either was.
 */
function uncitedCorrections(
  population: string,
  runs: readonly RunHistory[],
  threshold: CountAndShare,
): Reading[] {
  const corrected = new Map<string, Set<string>>();
  const uncited = new Map<string, Set<string>>();
  const add = (byField: Map<string, Set<string>>, field: string, runId: string) => {
    const runIds = byField.get(field) ?? new Set<string>();
    runIds.add(runId);
    byField.set(field, runIds);
  };
  for (const { runId, events } of runs) {
    for (const review of personReviews(events)) {
      if (review.action !== "correct") continue;
      const correction = offerAt(events, review.offerSeq);
      if (correction === undefined) continue;
      const lookups = new Set(
        events.flatMap((event) =>
          event.type === "lookup_called" && event.result.ok && event.seq < review.seq
            ? [event.result.sourceId]
            : [],
        ),
      );
      for (const change of review.changes) {
        // A value given back unchanged isn't a correction.
        if ("before" in change && canonicalJson(change.before) === canonicalJson(change.after)) {
          continue;
        }
        const field = topLevel(change.field);
        add(corrected, field, runId);
        const cited = citationsUnder(correction.sent.citations, field);
        if (!cited.some((citation) => lookups.has(citation.source))) add(uncited, field, runId);
      }
    }
  }
  return [...corrected]
    .sort(([a], [b]) => compare(a, b))
    .flatMap(([field, runIds]): Reading[] => {
      const missing = uncited.get(field) ?? new Set<string>();
      const rate = { count: missing.size, of: runIds.size };
      if (!reaches(rate, threshold)) return [];
      const ordered = runs.map((run) => run.runId).filter((runId) => missing.has(runId));
      return [{ kind: "uncited_correction", population, field, uncited: rate, runIds: ordered }];
    });
}

/** Checks whose flags a person marks wrong more than the threshold allows, verdict by verdict. */
function wrongFlags(
  population: string,
  cases: readonly LabeledCase[],
  threshold: CountAndShare,
): Reading[] {
  const byCheck = new Map<string, { right: number; wrong: number; runIds: string[] }>();
  for (const labeled of cases) {
    for (const { checkId, verdict } of labeled.verdicts) {
      const counts = byCheck.get(checkId) ?? { right: 0, wrong: 0, runIds: [] };
      counts[verdict] += 1;
      if (verdict === "wrong") counts.runIds.push(labeled.runId);
      byCheck.set(checkId, counts);
    }
  }
  return [...byCheck]
    .sort(([a], [b]) => compare(a, b))
    .flatMap(([checkId, { right, wrong, runIds }]): Reading[] => {
      const rate = { count: wrong, of: right + wrong };
      if (!reaches(rate, threshold)) return [];
      return [{ kind: "wrong_flag", population, checkId, wrong: rate, runIds: distinct(runIds) }];
    });
}

/**
 * Checks whose blocker people settle over. A person faced a check's blocker in a run when it
 * stood on the agent offer they reviewed or on their own correction; they settled over it when
 * their correction carried it and the review recorded an override, which the loop records only
 * when something stood. An override over missing fields alone is no check's blocker.
 */
function overriddenBlockers(
  population: string,
  runs: readonly RunHistory[],
  threshold: CountAndShare,
): Reading[] {
  const faced = new Map<string, Set<string>>();
  const overridden = new Map<string, Set<string>>();
  const add = (byCheck: Map<string, Set<string>>, checkId: string, runId: string) => {
    const runIds = byCheck.get(checkId) ?? new Set<string>();
    runIds.add(runId);
    byCheck.set(checkId, runIds);
  };
  for (const { runId, events } of runs) {
    for (const review of personReviews(events)) {
      const agentOffer = events.findLast(
        (event): event is OfferMade =>
          event.type === "offer_made" && event.by.kind === "agent" && event.seq < review.seq,
      );
      const own = offerAt(events, review.offerSeq);
      const correction = own?.by.kind === "agent" ? undefined : own;
      for (const checkId of [...blockersOn(agentOffer), ...blockersOn(correction)]) {
        add(faced, checkId, runId);
      }
      if (review.override !== undefined) {
        for (const checkId of blockersOn(correction)) add(overridden, checkId, runId);
      }
    }
  }
  return [...faced]
    .sort(([a], [b]) => compare(a, b))
    .flatMap(([checkId, runIds]): Reading[] => {
      const settledOver = overridden.get(checkId) ?? new Set<string>();
      const rate = { count: settledOver.size, of: runIds.size };
      if (!reaches(rate, threshold)) return [];
      const ordered = runs.map((run) => run.runId).filter((runId) => settledOver.has(runId));
      return [
        { kind: "overridden_blocker", population, checkId, overridden: rate, runIds: ordered },
      ];
    });
}

/**
 * Whether the latest window of spot checks holds enough more corrections than the window
 * before it. Windows are equal in size, so comparing counts compares rates; with fewer than
 * two full windows there's no rise to read.
 */
function risingSpotChecks(
  population: string,
  runs: readonly RunHistory[],
  casesByRun: ReadonlyMap<string, readonly LabeledCase[]>,
  threshold: ReadingThresholds["risingSpotChecks"],
): Reading[] {
  const checks = spotChecksOf(runs, casesByRun);
  const { window, minRise } = threshold;
  if (window < 1 || checks.length < 2 * window) return [];
  const latest = checks.slice(-window);
  const previous = checks.slice(-2 * window, -window);
  const latestRate = correctedRate(latest);
  const previousRate = correctedRate(previous);
  if (latestRate.count - previousRate.count < minRise) return [];
  return [
    {
      kind: "rising_spot_checks",
      population,
      previous: previousRate,
      latest: latestRate,
      runIds: latest.filter((check) => check.corrected).map((check) => check.runId),
    },
  ];
}

function reaches(rate: Rate, threshold: CountAndShare): boolean {
  return (
    rate.of > 0 && rate.count >= threshold.minCount && rate.count / rate.of >= threshold.minShare
  );
}

function personReviews(events: readonly StoredEvent[]): Review[] {
  return events.filter(
    (event): event is Review => event.type === "reviewed" && event.by.kind === "person",
  );
}

function offerAt(events: readonly StoredEvent[], seq: number | undefined): OfferMade | undefined {
  if (seq === undefined) return undefined;
  return events.find(
    (event): event is OfferMade => event.type === "offer_made" && event.seq === seq,
  );
}

function blockersOn(offer: OfferMade | undefined): string[] {
  if (offer === undefined) return [];
  return distinct(
    offer.validation.findings
      .filter((finding) => finding.severity === "blocker")
      .map((finding) => finding.checkId),
  );
}

function citationsUnder(
  citations: OfferMade["sent"]["citations"],
  field: string,
): OfferMade["sent"]["citations"][string] {
  return Object.entries(citations)
    .filter(([path]) => path === field || path.startsWith(`${field}.`))
    .flatMap(([, cited]) => cited);
}

function topLevel(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

function distinct<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

/** Code-unit order, so readings don't depend on the machine's locale. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
