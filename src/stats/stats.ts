import { type AnyContract, BUILTIN_CHECKS, canonicalJson, type Field } from "../contract/index.ts";
import {
  type LabeledCase,
  type Ledger,
  majorOf,
  parseReplayPopulation,
  readOnly,
  type StoredEvent,
  type StoredEventOf,
} from "../ledger/index.ts";
import {
  type AnswersLookup,
  answersFromEvents,
  chainAnswers,
  labelAgreement,
  reviewAgreement,
} from "./agreement.ts";
import { type ChangeTally, emptyTally, frozenTally, tallyChange } from "./change.ts";
import type { BlindLabels } from "./labels.ts";
import { readingsOf } from "./readings/readings.ts";
import { correctedRate, spotChecksOf } from "./readings/spot.ts";
import type { Readings, ReadingThresholds } from "./readings/types.ts";
import {
  CLIENT_CALLOUT,
  CURVE_WINDOW,
  type FieldStats,
  type FindingCount,
  type FlagVerdicts,
  type JudgmentCost,
  type OutcomeMix,
  type PopulationSource,
  type PopulationStats,
  type Rate,
  type StatsReport,
  type VersionCurve,
} from "./types.ts";

export interface StatsOptions {
  /** The instant stats are read, ISO 8601: abandonment is worked out against it. */
  readonly at: string;
  /** The contracts, so checks that never fired are listed with zero findings. */
  readonly contracts?: readonly AnyContract[];
  /** Only this population. */
  readonly population?: string;
  /** Overrides for some readings' thresholds; the rest keep their defaults. */
  readonly thresholds?: Partial<ReadingThresholds>;
  /**
   * The judgment's answers by request key, beyond those the read runs' judged events hold, such
   * as a committed cache: what blind labels, and reviews whose submit recorded no answers, are
   * compared with.
   */
  readonly answers?: AnswersLookup;
  /**
   * People's blind answers on samples of recorded work, each compared with the model's answers
   * for the keys it labels. Each file's contract version must be among the contracts given.
   */
  readonly blindLabels?: readonly BlindLabels[];
}

type Start = StoredEventOf<"run_started">;
type OfferMade = StoredEventOf<"offer_made">;

/** One run's history, with what the measures read from it picked out once. */
interface RunFacts {
  readonly start: Start;
  readonly events: readonly StoredEvent[];
  readonly agentOffers: readonly OfferMade[];
  readonly settled: StoredEventOf<"settled"> | undefined;
  /** Whether another run of the chain it settled with settled on a review. */
  readonly chainReviewed: boolean;
  readonly cases: readonly LabeledCase[];
}

/**
 * Every measure of the stats table, per population, from the ledger alone. Populations come in
 * the order their first run started; a population's source is read from its runs' recorded
 * fields, never parsed back out of its key.
 */
export async function statsOf(ledger: Ledger, options: StatsOptions): Promise<StatsReport> {
  const atMs = Date.parse(options.at);
  if (Number.isNaN(atMs)) throw new Error(`"${options.at}" isn't an ISO 8601 instant`);
  const filter = options.population === undefined ? {} : { population: options.population };
  // Replays fill captured cases again and are never reviewed or settled: no measure of live
  // work may count them, and they're scored in their own replay row instead.
  const starts = (await ledger.runs(filter)).filter(
    (start) => parseReplayPopulation(start.population) === undefined,
  );
  const casesByRun = Map.groupBy(await ledger.cases(filter), (labeled) => labeled.runId);
  // Readings only suggest; they get a view that can't record, so nothing they read acts.
  const readings = await readingsOf(readOnly(ledger), options);
  const everAtAuto = new Set(
    (await ledger.decisions(filter))
      .filter((decision) => decision.to === "auto")
      .map((decision) => decision.population),
  );

  const groups = await Promise.all(
    [...Map.groupBy(starts, (start) => start.population)].map(async ([population, runStarts]) => ({
      population,
      runStarts,
      runs: await Promise.all(
        runStarts.map(async (start): Promise<RunFacts> => {
          const events = await ledger.events(start.runId);
          const settled = events.find(isSettled);
          return {
            start,
            events,
            agentOffers: events.filter(
              (event): event is OfferMade =>
                event.type === "offer_made" && event.by.kind === "agent",
            ),
            settled,
            chainReviewed: await chainReviewed(ledger, start.runId, settled),
            cases: casesByRun.get(start.runId) ?? [],
          };
        }),
      ),
    })),
  );
  const answers = chainAnswers(
    answersFromEvents(groups.flatMap((group) => group.runs.flatMap((run) => run.events))),
    ...(options.answers === undefined ? [] : [options.answers]),
  );

  const populations: PopulationStats[] = [];
  for (const { population, runStarts, runs } of groups) {
    const contract = options.contracts?.find(
      (candidate) =>
        candidate.name === runStarts[0]?.contract.name &&
        candidate.version === runStarts[0]?.contract.version,
    );
    const found = readings.populations.find((read) => read.population === population);
    populations.push(
      populationStats(population, runs, contract, {
        rung: await ledger.rungOf(population),
        everAtAuto: everAtAuto.has(population),
        readings: { found: found?.found ?? [], unread: found?.unread ?? [] },
        atMs,
        answers,
      }),
    );
  }
  const blindLabels = (options.blindLabels ?? []).map((labels) => {
    const contract = options.contracts?.find(
      (candidate) =>
        candidate.name === labels.contract.name && candidate.version === labels.contract.version,
    );
    if (contract === undefined) {
      throw new Error(
        `Blind labels by ${labels.labeledBy} answer ${labels.contract.name}@${labels.contract.version}'s questions; give that contract to compare them`,
      );
    }
    return {
      contract: { ...labels.contract },
      agreement: labelAgreement(contract, labels, answers),
    };
  });
  return {
    at: options.at,
    populations,
    versionCurves: versionCurves(populations),
    blindLabels,
  };
}

const isSettled = (event: StoredEvent): event is StoredEventOf<"settled"> =>
  event.type === "settled";

/**
 * Whether a run settled on its own submit went through with a chain another of whose runs was
 * reviewed. The other runs may be another contract's, outside any population filter, so they're
 * read from the ledger rather than from the runs being counted.
 */
async function chainReviewed(
  ledger: Ledger,
  runId: string,
  settled: StoredEventOf<"settled"> | undefined,
): Promise<boolean> {
  if (settled?.via.type !== "submitted" || settled.chain === undefined) return false;
  for (const other of settled.chain) {
    if (other === runId) continue;
    const theirs = (await ledger.events(other)).find(isSettled);
    if (theirs?.via.type === "reviewed") return true;
  }
  return false;
}

interface PopulationContext {
  readonly rung: PopulationStats["rung"];
  /** Whether any decision has put the population at auto, where spot checks happen. */
  readonly everAtAuto: boolean;
  readonly readings: Readings;
  readonly atMs: number;
  readonly answers: AnswersLookup;
}

function populationStats(
  population: string,
  runs: readonly RunFacts[],
  contract: AnyContract | undefined,
  { rung, everAtAuto, readings, atMs, answers }: PopulationContext,
): PopulationStats {
  const first = runs[0]?.start;
  if (first === undefined) throw new Error(`Population "${population}" has no runs`);
  const source = sourceOf(runs);
  const settled = runs.filter((run) => run.settled !== undefined);
  const offered = runs.filter((run) => run.agentOffers.length > 0);
  const allCases = runs.flatMap((run) => run.cases);
  const reviewedBy = (kind: "person" | "automated"): Rate => ({
    count: runs.filter((run) => run.cases.some((labeled) => labeled.reviewer.kind === kind)).length,
    of: runs.length,
  });

  return {
    population,
    contract: { ...first.contract },
    source,
    runs: runs.length,
    rung,
    firstOfferPassRate: {
      count: offered.filter(
        (run) => !run.agentOffers[0]?.validation.findings.some((f) => f.severity === "blocker"),
      ).length,
      of: offered.length,
    },
    offersPerSettlement:
      settled.length === 0
        ? undefined
        : settled.reduce((sum, run) => sum + run.agentOffers.length, 0) / settled.length,
    outcomes: outcomeMix(runs, atMs),
    findings: findingCounts(runs, contract),
    reviewRate: { person: reviewedBy("person"), automated: reviewedBy("automated") },
    fields: fieldStats(runs, contract),
    flagVerdicts: flagVerdicts(allCases),
    cases: {
      person: allCases.filter((labeled) => labeled.reviewer.kind === "person").length,
      automated: allCases.filter((labeled) => labeled.reviewer.kind === "automated").length,
    },
    // A population never at auto has had no spot check to correct, which isn't the same as
    // spot checks that came back clean; once it has been, even none judged yet is a count.
    spotChecks: everAtAuto
      ? correctedRate(
          spotChecksOf(
            runs.map((run) => ({ runId: run.start.runId, events: run.events })),
            new Map(runs.map((run) => [run.start.runId, run.cases])),
          ),
        )
      : "not_applicable",
    judgmentCost: judgmentCostOf(runs),
    answerAgreement:
      contract === undefined
        ? []
        : reviewAgreement(
            contract,
            runs.map((run) => run.events),
            answers,
          ),
    readings,
    callout: source.kind === "client" ? CLIENT_CALLOUT : undefined,
    warnings: warningsOf(runs, source, contract),
  };
}

/**
 * Who filled the population, from its runs' recorded fields. A run that names a client came
 * through a client we don't control, so the client wins over a fulfiller: the call-out must
 * show whenever a model, prompt or tools outside ours could have filled it.
 */
function sourceOf(runs: readonly RunFacts[]): PopulationSource {
  const first = runs[0]?.start;
  if (first === undefined) return { kind: "direct" };
  const label = first.label === undefined ? {} : { label: first.label };
  if (first.client !== undefined) {
    const versions = distinct(
      runs.flatMap((run) => (run.start.client === undefined ? [] : [run.start.client.version])),
    );
    return {
      kind: "client",
      name: first.client.name,
      major: majorOf(first.client.version),
      ...label,
      versions,
    };
  }
  if (first.fulfiller !== undefined) return { kind: "fulfiller", ...first.fulfiller, ...label };
  return { kind: "direct", ...label };
}

function warningsOf(
  runs: readonly RunFacts[],
  source: PopulationSource,
  contract: AnyContract | undefined,
): string[] {
  const warnings: string[] = [];
  const answered = runs.some((run) =>
    run.events.some((event) => event.type === "reviewed" && event.answers !== undefined),
  );
  if (answered && contract === undefined) {
    const first = runs[0]?.start.contract;
    warnings.push(
      `Reviews here answer judgment questions, but ${first === undefined ? "the contract" : `${first.name}@${first.version}`} wasn't given, so their agreement with the model can't be worked out: it compares each answer by its question's kind.`,
    );
  }
  const stillpoints = distinct(runs.map((run) => run.start.stillpoint));
  if (stillpoints.length > 1) {
    warnings.push(
      `Runs here were recorded under ${stillpoints.length} stillpoint versions (${stillpoints.join(", ")}); a change to validation changes findings, so they may not compare.`,
    );
  }
  if (source.kind === "client" && source.versions.length > 1) {
    warnings.push(
      `Runs here carry ${source.versions.length} versions of ${source.name} (${source.versions.join(", ")}), pooled under ${source.major}: a minor-version change is in these numbers.`,
    );
  }
  return warnings;
}

/** The population's judged events added up: calls, cache hits, failures and their cost. */
function judgmentCostOf(runs: readonly RunFacts[]): JudgmentCost {
  let calls = 0;
  let cached = 0;
  let failed = 0;
  let judgedRuns = 0;
  let totalUsd = 0;
  for (const run of runs) {
    const judged = run.events.filter((event) => event.type === "judged");
    if (judged.length > 0) judgedRuns += 1;
    for (const event of judged) {
      calls += 1;
      if (event.result.ok && event.result.cached) cached += 1;
      if (!event.result.ok) failed += 1;
      totalUsd += event.costUsd;
    }
  }
  return {
    calls,
    cached,
    failed,
    judgedRuns,
    totalUsd,
    perRunUsd: runs.length === 0 ? 0 : totalUsd / runs.length,
  };
}

/**
 * Each run counted once, by where it stands at `atMs`. A run waiting for a person is never
 * abandoned, since the wait is the person's; any other unfinished run is, once its last event is
 * further back than its recorded idle limit.
 */
function outcomeMix(runs: readonly RunFacts[], atMs: number): OutcomeMix {
  const mix = {
    settledWithoutReview: 0,
    settledWithChain: 0,
    settledAfterReview: 0,
    rejected: 0,
    exhausted: 0,
    inReview: 0,
    stillBlocked: 0,
    open: 0,
    abandoned: 0,
  };
  for (const run of runs) mix[outcomeOf(run, atMs)] += 1;
  return mix;
}

function outcomeOf(run: RunFacts, atMs: number): keyof OutcomeMix {
  if (run.settled !== undefined) {
    if (run.settled.via.type === "reviewed") return "settledAfterReview";
    return run.chainReviewed ? "settledWithChain" : "settledWithoutReview";
  }
  const { events } = run;
  if (events.some((event) => event.type === "reviewed" && event.action === "reject")) {
    return "rejected";
  }
  const submits = events.filter(
    (event): event is StoredEventOf<"submitted"> => event.type === "submitted",
  );
  const toReview = submits.findLast((submit) => submit.result === "review");
  if (toReview !== undefined) {
    return toReview.reasons.some((reason) => reason.kind === "exhausted")
      ? "exhausted"
      : "inReview";
  }
  const lastAt = Date.parse(events.at(-1)?.at ?? run.start.at);
  if (atMs - lastAt > run.start.idleLimitHours * 3_600_000) return "abandoned";
  return submits.at(-1)?.result === "blocked" ? "stillBlocked" : "open";
}

interface Counting {
  findings: number;
  readonly runIds: Set<string>;
}

/**
 * How often each check fired at each top-level field, over every agent offer. A finding naming
 * several places inside one field counts once for that field.
 */
function findingCounts(
  runs: readonly RunFacts[],
  contract: AnyContract | undefined,
): FindingCount[] {
  const rows = new Map<string, DeclaredCheck & { readonly field: string } & Counting>();
  const row = (check: DeclaredCheck, field: string) => {
    const key = JSON.stringify([check.checkId, field]);
    let found = rows.get(key);
    if (found === undefined) {
      const { checkId, checkKind, severity } = check;
      found = { checkId, checkKind, severity, field, findings: 0, runIds: new Set() };
      rows.set(key, found);
    }
    return found;
  };

  // Declared rows first, in the order validation runs them, so a check that never fired shows.
  if (contract !== undefined) {
    for (const [check, fields] of declaredCoverage(contract)) {
      for (const field of fields) row(check, field);
    }
  }
  const declared = rows.size;

  for (const run of runs) {
    for (const offer of run.agentOffers) {
      for (const finding of offer.validation.findings) {
        for (const field of distinct(finding.path.map(topLevel))) {
          const counted = row(finding, field);
          counted.findings += 1;
          counted.runIds.add(run.start.runId);
        }
      }
    }
  }

  const all = [...rows.values()];
  const fired = all.slice(declared).sort(byCheckThenField);
  return [...all.slice(0, declared), ...fired].map(({ runIds, ...counted }) => ({
    ...counted,
    runs: runIds.size,
  }));
}

/**
 * Every check that can fire on the contract, with the fields it can fire at: the built-ins at
 * the fields they apply to, then the contract's checks at the fields they cover.
 */
function declaredCoverage(contract: AnyContract): [DeclaredCheck, readonly string[]][] {
  const names = Object.keys(contract.fields);
  const holding = (kind: "extracted" | "derived") =>
    names.filter((name) => holds(contract.fields[name], kind));
  const builtin = (check: { id: string; severity: Severity }): DeclaredCheck => ({
    checkId: check.id,
    checkKind: "builtin",
    severity: check.severity,
  });
  return [
    [builtin(BUILTIN_CHECKS.schema), names],
    [builtin(BUILTIN_CHECKS.citesRecordedSource), names],
    [builtin(BUILTIN_CHECKS.extractedMatchesSource), holding("extracted")],
    [builtin(BUILTIN_CHECKS.derivedHasCitation), holding("derived")],
    ...contract.checks.map((check): [DeclaredCheck, readonly string[]] => [
      { checkId: check.id, checkKind: "contract", severity: check.severity },
      check.covers,
    ]),
  ];
}

type Severity = FindingCount["severity"];
type DeclaredCheck = Pick<FindingCount, "checkId" | "checkKind" | "severity">;

function holds(field: Field | undefined, kind: "extracted" | "derived"): boolean {
  if (field === undefined) return false;
  return field.kind === "list"
    ? Object.values(field.parts).some((part) => part.kind === kind)
    : field.kind === kind;
}

/**
 * Per field: reviews and corrections by reviewer kind, supplied-only settled values, the kinds
 * of change people made and the field's correction curve. A review counts when it settled the
 * run from an agent offer, so each run counts once and a correction is always against what the
 * agent last offered.
 */
function fieldStats(runs: readonly RunFacts[], contract: AnyContract | undefined): FieldStats[] {
  const settling = runs.flatMap((run) =>
    run.cases.filter(
      (labeled) =>
        labeled.action !== "reject" &&
        labeled.acceptedValues !== undefined &&
        labeled.agentOfferSeq !== undefined,
    ),
  );

  const declared = contract === undefined ? [] : Object.keys(contract.fields);
  const seen = new Set<string>();
  for (const run of runs) {
    const valueSets = [...run.agentOffers.map((offer) => offer.draft.values), run.settled?.values];
    for (const values of valueSets) for (const field of Object.keys(values ?? {})) seen.add(field);
  }
  for (const labeled of settling) {
    for (const change of labeled.changes) seen.add(topLevel(change.field));
  }
  const fields = [...declared, ...[...seen].filter((field) => !declared.includes(field)).sort()];

  return fields.map((field) => {
    const reviewing = settling.filter((labeled) => reviews(labeled, field));
    const tally = (kind: "person" | "automated") => {
      const byKind = reviewing.filter((labeled) => labeled.reviewer.kind === kind);
      return {
        reviewed: byKind.length,
        corrected: byKind.filter((labeled) => labeled.changedFields.includes(field)).length,
      };
    };
    const persons = reviewing.filter((labeled) => labeled.reviewer.kind === "person");
    return {
      field,
      person: tally("person"),
      automated: tally("automated"),
      suppliedOnly: suppliedOnly(runs, field),
      changes: changeKinds(persons, field),
      curve: curveOf(persons, field),
    };
  });
}

/** Whether a settling review judged the field: the agent offered it, or the review settled it. */
function reviews(labeled: LabeledCase, field: string): boolean {
  return (
    Object.hasOwn(labeled.agentValues, field) || Object.hasOwn(labeled.acceptedValues ?? {}, field)
  );
}

/**
 * Of the settled runs that settled the field, those whose value rests only on the agent's word:
 * it has citations at or under its path, and every one names text the agent supplied.
 */
function suppliedOnly(runs: readonly RunFacts[], field: string): Rate {
  let count = 0;
  let of = 0;
  for (const run of runs) {
    const { settled } = run;
    if (settled === undefined || !Object.hasOwn(settled.values, field)) continue;
    of += 1;
    const offer = run.events.find(
      (event): event is OfferMade => event.type === "offer_made" && event.seq === settled.offerSeq,
    );
    const supplied = new Set(
      run.events.flatMap((event) =>
        event.type === "offer_made" ? event.supplied.map((text) => text.sourceId) : [],
      ),
    );
    const citations = Object.entries(offer?.draft.citations ?? {})
      .filter(([path]) => path === field || path.startsWith(`${field}.`))
      .flatMap(([, cited]) => cited);
    if (citations.length > 0 && citations.every((citation) => supplied.has(citation.source))) {
      count += 1;
    }
  }
  return { count, of };
}

/** What people changed in the field, by kind; a value given back unchanged isn't a change. */
function changeKinds(persons: readonly LabeledCase[], field: string): FieldStats["changes"] {
  const tally: ChangeTally = emptyTally();
  for (const labeled of persons) {
    for (const change of labeled.changes) {
      if (topLevel(change.field) !== field) continue;
      if ("before" in change && canonicalJson(change.before) === canonicalJson(change.after)) {
        continue;
      }
      tallyChange(tally, change);
    }
  }
  return frozenTally(tally);
}

/**
 * The field's correction rate in fixed windows over persons' reviews of it, which come in run
 * start order because the ledger lists cases that way.
 */
function curveOf(persons: readonly LabeledCase[], field: string): Rate[] {
  const curve: Rate[] = [];
  for (let i = 0; i < persons.length; i += CURVE_WINDOW) {
    const window = persons.slice(i, i + CURVE_WINDOW);
    curve.push({
      count: window.filter((labeled) => labeled.changedFields.includes(field)).length,
      of: window.length,
    });
  }
  return curve;
}

function flagVerdicts(cases: readonly LabeledCase[]): FlagVerdicts[] {
  const byCheck = new Map<string, { right: number; wrong: number }>();
  // A person's verdict is the signal for relaxing a flag; an automated reviewer's isn't theirs.
  for (const labeled of cases) {
    if (labeled.reviewer.kind !== "person") continue;
    for (const { checkId, verdict } of labeled.verdicts) {
      const counts = byCheck.get(checkId) ?? { right: 0, wrong: 0 };
      counts[verdict] += 1;
      byCheck.set(checkId, counts);
    }
  }
  return [...byCheck]
    .sort(([a], [b]) => compare(a, b))
    .map(([checkId, counts]) => ({ checkId, ...counts }));
}

/**
 * Each field's person-corrected rate across the versions of one contract filled by one source.
 * The source is the population key without its leading `name@version`, so populations that
 * differ only in contract version line up.
 */
function versionCurves(populations: readonly PopulationStats[]): VersionCurve[] {
  const groups = Map.groupBy(populations, (stats) =>
    JSON.stringify([stats.contract.name, sourceKeyOf(stats)]),
  );
  const curves: VersionCurve[] = [];
  for (const members of groups.values()) {
    const [first] = members;
    if (first === undefined) continue;
    const ordered = [...members].sort((a, b) => a.contract.version - b.contract.version);
    const fields = distinct(members.flatMap((stats) => stats.fields.map((f) => f.field)));
    for (const field of fields) {
      curves.push({
        contract: first.contract.name,
        source: sourceKeyOf(first),
        field,
        versions: ordered.map((stats) => {
          const found = stats.fields.find((f) => f.field === field);
          return {
            version: stats.contract.version,
            corrected: { count: found?.person.corrected ?? 0, of: found?.person.reviewed ?? 0 },
          };
        }),
      });
    }
  }
  return curves;
}

function sourceKeyOf(stats: PopulationStats): string {
  const prefix = `${stats.contract.name}@${stats.contract.version}`;
  return stats.population.startsWith(prefix)
    ? stats.population.slice(prefix.length).trim()
    : stats.population;
}

function topLevel(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

function distinct<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function byCheckThenField(
  a: Pick<FindingCount, "checkId" | "field">,
  b: Pick<FindingCount, "checkId" | "field">,
): number {
  return compare(a.checkId, b.checkId) || compare(a.field, b.field);
}

/** Code-unit order, so the report doesn't depend on the machine's locale. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
