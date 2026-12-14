import { judgeCase } from "../../cases/index.ts";
import {
  type AnyContract,
  BUILTIN_CHECKS,
  canonicalJson,
  dependenciesOf,
  describeAnswer,
  type Validation,
} from "../../contract/index.ts";
import {
  casesOf,
  type LabeledCase,
  majorOf,
  parseReplayPopulation,
  populationKey,
  qualifies,
  type ReadonlyLedger,
  type Reviewer,
  type StoredEvent,
  type StoredEventOf,
  type UpstreamLink,
} from "../../ledger/index.ts";
import { agentViewHash } from "../../schema/index.ts";
import {
  type AnswersLookup,
  answersFromEvents,
  CLIENT_CALLOUT,
  CURVE_WINDOW,
  chainAnswers,
  DEFAULT_READING_THRESHOLDS,
  labelAgreement,
  type PopulationSource,
  reviewAgreement,
  unvaryingAnswers,
} from "../../stats/index.ts";
import { coverage } from "../../validate/index.ts";
import { cleanRunsFor, lowerBound } from "./bound.ts";
import type {
  AgreementRow,
  Beside,
  BuildCase,
  Carryover,
  CaseCoverage,
  CaseJudgment,
  CaseOptions,
  CaseReplay,
  Correction,
  Disagreement,
  Evidence,
  FieldRate,
  MovedRun,
  PastDecision,
  Recency,
  Reject,
  RuleOfThreeRow,
  Unread,
  UpstreamMiss,
  UpstreamOut,
} from "./types.ts";

export { formatCase } from "./format.ts";

type Start = StoredEventOf<"run_started">;
type Submitted = StoredEventOf<"submitted">;
type Kind = Reviewer["kind"];

/** Where the walk back through earlier versions stopped, and why. */
interface Stop {
  readonly version: number;
  readonly view: "changed" | "unknown";
  /** Of that version's reviewed runs, those this version judges differently. */
  readonly moved: number;
  readonly runs: number;
  /** Of them, those this version's judgment has no answers for, so it can't judge them again. */
  readonly unanswered: number;
}

/**
 * The automated reviewer replay scores as. Only its scores count in the replay row, so an
 * automated score of another name can't pass for replay's.
 */
const REPLAY_REVIEWER_NAME = "replay";

/** The agreement levels the rule-of-three table shows. */
const LEVELS = [0.9, 0.95, 0.98, 0.99] as const;

/** One run as the case reads it, at the instant the case is read. */
interface RunRecord {
  readonly start: Start;
  /** The run's events recorded at or before the instant the case is read at. */
  readonly events: readonly StoredEvent[];
  readonly evidence: Evidence;
  /** Every review of the run, in order. */
  readonly reviews: readonly LabeledCase[];
  /**
   * The review the run counts by: its last. A correction a blocker kept from settling leaves the
   * run in review, so a later review is the one that decided it; each run counts once.
   */
  readonly review: LabeledCase | undefined;
  /** The submit that review followed. */
  readonly submit: Submitted | undefined;
  /** Fields that review didn't judge: named by the reviewer or the caller, or withdrawn. */
  readonly unjudged: ReadonlySet<string>;
  /** Fields whose label was found wrong after the review, with why. */
  readonly withdrawn: { readonly fields: ReadonlySet<string>; readonly reason: string } | undefined;
  /** Clean under the version the run ran under, from its recorded submit. */
  readonly cleanThen: boolean;
  /** Clean under the case's version: the same as `cleanThen` for a run of that version. */
  readonly cleanNow: boolean;
  /** The case's version's validation of the reviewed offer, for a run judged again. */
  readonly judged: Validation | undefined;
  /**
   * The run revised against a flag before its review: it went to a person whatever it looked
   * like after, so it never counts as clean.
   */
  readonly revised: boolean;
  /** Judged again, the case's judgment found no answers for it, so it can't be judged now. */
  readonly unanswered: boolean;
  /**
   * The upstream runs whose fields this run read didn't settle as given: the run is left out of
   * agreement. None for a run with no upstream runs, or whose upstream fields stood.
   */
  readonly upstreamMisses: readonly UpstreamMiss[];
}

/**
 * What makes a run clean: it was reviewed, it never revised against a flag, and the submit its
 * review followed went to review or settled for no reason but the rung (`assist`), a spot
 * check (`spot_check`) or its chain (`chain`, a clean run at auto held for runs linked to it): no
 * blocker, no flag (a judgment's included), no failed judgment, no
 * missing field, not sent as is, not exhausted and not revised. Those are the runs auto would
 * have settled unread, the only runs a promotion changes, so agreement counts only them.
 */
function cleanByRecord(submit: Submitted | undefined, revised: boolean): boolean {
  return (
    !revised &&
    submit !== undefined &&
    submit.result !== "blocked" &&
    submit.reasons.every(
      (reason) =>
        reason.kind === "assist" || reason.kind === "spot_check" || reason.kind === "chain",
    )
  );
}

/**
 * A run of an earlier version judged again under this one is clean when its reviewed offer,
 * judged now against the context it recorded, would have settled on its own: no blocker, no
 * flag (a judgment's included) and no missing field, it was submitted complete rather than as
 * is, and it never revised against a flag. That's the route a clean submit takes, so the two
 * definitions agree. A run that can't be judged under this version counts as drawing findings:
 * nothing shows auto would have settled it.
 */
function cleanByJudging(
  validation: Validation | undefined,
  submit: Submitted | undefined,
  revised: boolean,
) {
  return (
    !revised &&
    validation !== undefined &&
    submit?.mode === "complete" &&
    validation.missing.length === 0 &&
    !validation.findings.some((finding) => finding.severity !== "info")
  );
}

function judged(
  contract: AnyContract,
  review: LabeledCase,
  answers: AnswersLookup,
): { validation: Validation | undefined; unanswered: boolean } {
  try {
    const { unanswered, ...validation } = judgeCase(contract, review, { answers });
    return { validation, unanswered };
  } catch {
    // An input the version's schema no longer parses: the run can't be judged under it.
    return { validation: undefined, unanswered: false };
  }
}

/**
 * Whether the run revised against a flag before the review: a submit sent a flag back to the
 * agent (`revise`), or a later one carried the flags it revised against (`revised`).
 */
function revisedBefore(events: readonly StoredEvent[], reviewSeq: number): boolean {
  return events.some(
    (event) =>
      event.type === "submitted" &&
      event.seq < reviewSeq &&
      event.reasons.some((reason) => reason.kind === "revise" || reason.kind === "revised"),
  );
}

/** Builds a population's promotion case from the ledger at one instant. */
export const buildCase: BuildCase = async (ledger, population, options) => {
  const atMs = Date.parse(options.at);
  if (Number.isNaN(atMs)) throw new Error(`"${options.at}" isn't an ISO 8601 instant`);
  const replays = parseReplayPopulation(population);
  if (replays !== undefined) {
    throw new Error(
      `${population} is a replay population, which runs no live work: its replays show in the case for ${replays.live}`,
    );
  }
  const { name, version, rest } = parseKey(population);
  const contract = options.contracts.find(
    (candidate) => candidate.name === name && candidate.version === version,
  );
  if (contract === undefined) {
    throw new Error(
      `The case for ${population} needs ${name} version ${version} among the contracts given`,
    );
  }
  const read = (key: string) => readRuns(ledger, key, atMs, options);
  const live = await read(population);
  const fieldOrder = Object.keys(contract.fields);
  const thisView = agentViewHash(contract);
  const answers = chainAnswers(
    await recordedAnswers(ledger, name, atMs),
    ...(options.answers === undefined ? [] : [options.answers]),
  );
  const judgeAgain = (run: RunRecord) => {
    const again =
      run.review === undefined
        ? { validation: undefined, unanswered: false }
        : judged(contract, run.review, answers);
    return {
      judged: again.validation,
      unanswered: again.unanswered,
      cleanNow: !again.unanswered && cleanByJudging(again.validation, run.submit, run.revised),
    };
  };

  // Walk back through earlier versions while the agent saw the same contract: their reviewed
  // runs are judged again under this version. The first version whose view changed goes beside;
  // one whose view can't be worked out stops the walk and is explained.
  const replayed: RunRecord[] = [];
  // Earlier runs this version's judgment has no answers for: not counted, but said.
  let unanswered = 0;
  const from: { version: number; population: string }[] = [];
  const beside: Beside[] = [];
  let stop: Stop | undefined;
  for (let earlier = version - 1; earlier >= 1 && stop === undefined; earlier--) {
    const key = [`${name}@${earlier}`, ...(rest === "" ? [] : [rest])].join(" ");
    const runs = await read(key);
    // A version with no runs here holds no evidence, so it neither carries over nor stops.
    if (runs.length === 0) continue;
    const view = viewOf(runs, options.contracts, name, earlier, thisView);
    const reviewed = runs.filter((run) => run.review !== undefined);
    if (view === "same") {
      from.unshift({ version: earlier, population: key });
      for (const run of reviewed) {
        const again = judgeAgain(run);
        if (again.unanswered) unanswered += 1;
        else replayed.push({ ...run, evidence: "replayed", ...again });
      }
      continue;
    }
    const judgedAgain =
      view === "changed" ? reviewed.map((run) => ({ run, ...judgeAgain(run) })) : [];
    // A run with no answers can't be judged now, so it's neither moved nor kept.
    const moved = judgedAgain.filter(
      (again) => !again.unanswered && again.run.cleanThen !== again.cleanNow,
    ).length;
    stop = {
      version: earlier,
      view,
      moved,
      runs: reviewed.length,
      unanswered: judgedAgain.filter((again) => again.unanswered).length,
    };
    if (view === "changed") {
      beside.push({
        population: key,
        why: "previous_version",
        agreement: agreementRows(runs, fieldOrder),
        moved,
      });
    }
  }

  const counts = from.length > 0;
  const evidence = [...live, ...(counts ? replayed : [])].sort(
    (a, b) => Date.parse(a.start.at) - Date.parse(b.start.at),
  );
  const agreement = agreementRows(evidence, fieldOrder);
  const source = sourceOf(live, population);

  if (source.kind === "client") {
    const previous = await previousMajor(ledger, population, source, atMs, options);
    if (previous !== undefined) beside.unshift(previous);
  }

  const covered = coverage(contract);
  const judging = contract.judgment !== undefined;
  const carryover: Carryover = {
    from,
    agentView: counts ? "same" : (stop?.view ?? "no_earlier_version"),
    counts,
    replayed: replayed.length,
    ...(judging ? { unanswered } : {}),
    line: carryoverLine(agreement, from, version, stop, unanswered),
  };
  const decisions = (await ledger.decisions({ population })).filter(
    (decision) => Date.parse(decision.at) <= atMs,
  );
  const qualified = (await ledger.qualifications({ population }))
    .filter((made) => Date.parse(made.at) <= atMs)
    .at(-1);
  const replay = await replayRow(ledger, population, atMs);

  const dependent = dependenciesOf(contract).length > 0;
  const judgment = judging
    ? caseJudgment(contract, evidence, answers, options.blindLabels ?? [])
    : undefined;
  const unmeasured =
    judgment === undefined ? [] : unmeasuredFields(covered.judged, contract, judgment);
  return {
    population,
    contract: { name, version },
    source,
    rung: decisions.at(-1)?.to ?? "assist",
    readAt: options.at,
    agreement,
    carryover,
    ...(qualified && {
      qualification: {
        at: qualified.at,
        by: qualified.by.name,
        cases: qualified.cases.count,
        reproduced: qualified.reproduced,
        qualifies: qualifies(qualified),
        misses: qualified.misses.map(({ runId, reviewSeq, fields, error }) => ({
          runId,
          reviewSeq,
          fields: [...fields],
          ...(error === undefined ? {} : { error }),
        })),
      },
    }),
    ...(replay && { replay }),
    moved: movedRuns(replayed),
    ...(dependent ? { upstreamOut: upstreamOutOf(evidence) } : {}),
    unread: {
      unchecked: [...covered.unchecked],
      unjudged: agreement.map((row) => ({ reviewer: row.reviewer, fields: row.unjudged })),
      ...(unmeasured.length === 0 ? {} : { unmeasured }),
    },
    coverage: caseCoverage(contract, covered),
    ...(judgment === undefined ? {} : { judgment }),
    ruleOfThree: LEVELS.map(
      (level): RuleOfThreeRow => ({ agreement: level, cleanRuns: cleanRunsFor(level) }),
    ),
    recency: recencyOf(evidence, source),
    beside,
    corrections: correctionsOf(evidence),
    rejects: rejectsOf(evidence),
    rates: ratesOf(evidence, fieldOrder),
    decisions: decisions.map(
      (decision): PastDecision => ({
        at: decision.at,
        by: decision.by.name,
        action: decision.action,
        from: decision.from,
        to: decision.to,
        reason: decision.reason,
        caseHash: decision.case.hash,
      }),
    ),
  };
};

/**
 * The replay row: the latest pass recorded for the population's replay population at or before
 * the instant, with each of its runs read as of the instant, so a person's later judgment of a
 * new field counts only once it's made.
 */
async function replayRow(
  ledger: ReadonlyLedger,
  population: string,
  atMs: number,
): Promise<CaseReplay | undefined> {
  // The key replayPopulationKey gives for this population's runs.
  const key = `${population} replay`;
  const pass = (await ledger.replayRecords({ population: key }))
    .filter((record) => Date.parse(record.at) <= atMs)
    .at(-1);
  if (pass === undefined) return undefined;

  const starts: string[] = [];
  let clean = 0;
  let waiting = 0;
  let agreed = 0;
  const disagreed: CaseReplay["disagreed"][number][] = [];
  for (const { runId, of } of pass.runs) {
    const events = (await ledger.events(runId)).filter((event) => Date.parse(event.at) <= atMs);
    const [start] = events;
    if (start !== undefined) starts.push(start.at);
    const scores = events.filter(
      (event): event is StoredEventOf<"replay_scored"> => event.type === "replay_scored",
    );
    const automated = scores.findLast(
      (score) => score.by.kind === "automated" && score.by.name === REPLAY_REVIEWER_NAME,
    );
    const submit = events.findLast((event): event is Submitted => event.type === "submitted");
    // Clean as a live run is, and on the draft the score read: a later offer was never submitted.
    const isClean =
      automated !== undefined &&
      submit?.offerSeq === automated.offerSeq &&
      cleanByRecord(submit, revisedBefore(events, Number.POSITIVE_INFINITY));
    if (!isClean) continue;
    clean += 1;
    const fresh = automated.fields.filter((score) => score.outcome === "new");
    const person = scores.findLast(
      (score) => score.by.kind === "person" && score.seq > automated.seq,
    );
    if (fresh.length > 0 && person === undefined) {
      waiting += 1;
      continue;
    }
    const differed = automated.fields
      .filter((score) => score.outcome === "differed")
      .map((score) => score.field);
    const judgedWrong = (fresh.length > 0 ? (person?.fields ?? []) : [])
      .filter((score) => score.outcome === "wrong")
      .map((score) => score.field);
    const wrong = [...differed, ...judgedWrong];
    if (wrong.length === 0) agreed += 1;
    else {
      disagreed.push({
        runId,
        of: { runId: of.runId, reviewSeq: of.reviewSeq },
        fields: wrong,
        // A person's call reads apart from a difference: one is a judgment, the other a fact.
        ...(judgedWrong.length === 0 || person === undefined
          ? {}
          : { judgedWrong: { by: person.by.name, fields: judgedWrong } }),
      });
    }
  }
  // A case not replayable left no run here, but its own run may be in this ledger.
  for (const { runId } of pass.notReplayable) {
    const [start] = await ledger.events(runId);
    if (start !== undefined) starts.push(start.at);
  }
  const sorted = starts.sort((a, b) => Date.parse(a) - Date.parse(b));
  const first = sorted[0];
  const last = sorted.at(-1);
  return {
    population: key,
    reviewer: { kind: "automated", name: REPLAY_REVIEWER_NAME },
    at: pass.at,
    by: pass.by.name,
    replayed: pass.runs.length,
    notReplayable: pass.notReplayable.map((missed) => ({ ...missed })),
    versions: [
      ...new Set([
        ...pass.runs.map((run) => run.of.version),
        ...pass.notReplayable.map((c) => c.version),
      ]),
    ].sort((a, b) => a - b),
    captured: first === undefined || last === undefined ? undefined : { first, last },
    clean,
    waiting,
    agreed,
    lowerBound: lowerBound(agreed, clean - waiting),
    disagreed,
  };
}

/** A population key's leading `name@version`, and what follows it. */
function parseKey(population: string): { name: string; version: number; rest: string } {
  const space = population.indexOf(" ");
  const head = space === -1 ? population : population.slice(0, space);
  const match = /^(.+)@(\d+)$/.exec(head);
  const version = Number(match?.[2]);
  if (match?.[1] === undefined || !Number.isSafeInteger(version) || version < 1) {
    throw new Error(`"${population}" isn't a population key: it starts with name@version`);
  }
  return { name: match[1], version, rest: space === -1 ? "" : population.slice(space + 1) };
}

/** A population's runs, each with only the events recorded at or before the instant. */
async function readRuns(
  ledger: ReadonlyLedger,
  population: string,
  atMs: number,
  options: CaseOptions,
): Promise<RunRecord[]> {
  const starts = (await ledger.runs({ population })).filter(
    (start) => Date.parse(start.at) <= atMs,
  );
  return Promise.all(
    starts.map(async (start): Promise<RunRecord> => {
      const events = (await ledger.events(start.runId)).filter(
        (event) => Date.parse(event.at) <= atMs,
      );
      const reviews = casesOf(events);
      const review = reviews.at(-1);
      const reviewed =
        review &&
        events.find((event) => event.type === "reviewed" && event.seq === review.reviewSeq);
      const withdrawn = options.withdrawn?.(start.runId);
      const unjudged = new Set([
        ...(reviewed?.type === "reviewed" ? (reviewed.unjudged ?? []) : []),
        ...(review === undefined ? [] : (options.unjudged?.(start.runId) ?? [])),
        ...(review === undefined ? [] : (withdrawn?.fields ?? [])),
      ]);
      const submit =
        review &&
        events.findLast(
          (event): event is Submitted => event.type === "submitted" && event.seq < review.reviewSeq,
        );
      const revised = review !== undefined && revisedBefore(events, review.reviewSeq);
      const cleanThen = review !== undefined && cleanByRecord(submit, revised);
      const upstreamMisses =
        review === undefined ? [] : await missesOf(ledger, start.upstream ?? [], atMs);
      return {
        start,
        events,
        evidence: "live",
        reviews,
        review,
        unjudged,
        withdrawn:
          withdrawn === undefined
            ? undefined
            : { fields: new Set(withdrawn.fields), reason: withdrawn.reason },
        cleanThen,
        cleanNow: cleanThen,
        judged: undefined,
        revised,
        unanswered: false,
        submit,
        upstreamMisses,
      };
    }),
  );
}

/**
 * Each upstream link whose read fields didn't settle as the run was given them, as of the
 * instant: compared with the upstream run's settled values, so a correction made and then
 * reverted counts as standing, since what settled is what the agent worked from.
 */
async function missesOf(
  ledger: ReadonlyLedger,
  links: readonly UpstreamLink[],
  atMs: number,
): Promise<UpstreamMiss[]> {
  const misses: UpstreamMiss[] = [];
  for (const link of links) {
    const events = (await ledger.events(link.runId)).filter(
      (event) => Date.parse(event.at) <= atMs,
    );
    const settled = events.find(
      (event): event is StoredEventOf<"settled"> => event.type === "settled",
    );
    const miss = { runId: link.runId, dependency: link.dependency };
    if (settled === undefined) {
      const rejected = events.some(
        (event) => event.type === "reviewed" && event.action === "reject",
      );
      misses.push({ ...miss, why: rejected ? "rejected" : "unsettled", fields: [] });
      continue;
    }
    const fields = Object.keys(link.values).filter(
      (field) => canonicalJson(link.values[field]) !== canonicalJson(settled.values[field]),
    );
    if (fields.length > 0) misses.push({ ...miss, why: "changed", fields });
  }
  return misses;
}

/** The reviewed runs left out of agreement for their upstream runs, in start order. */
function upstreamOutOf(evidence: readonly RunRecord[]): UpstreamOut[] {
  return evidence
    .filter((run) => run.upstreamMisses.length > 0)
    .map((run) => ({
      runId: run.start.runId,
      startedAt: run.start.at,
      evidence: run.evidence,
      upstream: run.upstreamMisses.map((miss) => ({ ...miss, fields: [...miss.fields] })),
    }));
}

/**
 * Whether an earlier version showed the agent what this one does: its runs' recorded views, or,
 * when none recorded one, the view of that version's contract if it was given.
 */
function viewOf(
  runs: readonly RunRecord[],
  contracts: readonly AnyContract[],
  name: string,
  version: number,
  thisView: string,
): "same" | "changed" | "unknown" {
  const recorded = [...new Set(runs.flatMap((run) => run.start.agentView ?? []))];
  const given = contracts.find(
    (candidate) => candidate.name === name && candidate.version === version,
  );
  const known = recorded.length > 0 ? recorded : given === undefined ? [] : [agentViewHash(given)];
  if (known.length === 0) return "unknown";
  return known.every((view) => view === thisView) ? "same" : "changed";
}

type Outcome =
  | { readonly kind: "agreed" }
  | { readonly kind: "disagreed"; readonly action: "correct" | "reject"; readonly fields: string[] }
  /** Every field the review changed had its label withdrawn: neither agreed nor disagreed. */
  | { readonly kind: "dropped" };

/** What a run's deciding review says about the agent's offer. */
function outcomeOf(run: RunRecord): Outcome {
  const review = run.review;
  if (review === undefined) return { kind: "dropped" };
  if (review.action === "reject") return { kind: "disagreed", action: "reject", fields: [] };
  const changed = changedOf(review);
  // A correction that changed no value left the agent's offer as it was: agreement.
  if (changed.length === 0) return { kind: "agreed" };
  const counted = changed.filter((field) => !run.withdrawn?.fields.has(field));
  if (counted.length === 0) return { kind: "dropped" };
  // An approval that changed values approved a correction already made, so it's a correction.
  return { kind: "disagreed", action: "correct", fields: counted };
}

/**
 * The fields a review changed from the agent's offer: against the values it settled, or, for a
 * correction a blocker kept from settling, the fields it gave a different value.
 */
function changedOf(review: LabeledCase): string[] {
  if (review.acceptedValues !== undefined) return [...review.changedFields];
  return [
    ...new Set(review.changes.filter(changesValue).map((change) => topLevel(change.field))),
  ].sort(compare);
}

function changesValue(change: LabeledCase["changes"][number]): boolean {
  return !("before" in change) || canonicalJson(change.before) !== canonicalJson(change.after);
}

/** People's row first and always; an automated row when any run here had an automated review. */
function agreementRows(runs: readonly RunRecord[], fieldOrder: readonly string[]): AgreementRow[] {
  const kinds: Kind[] = ["person"];
  if (runs.some((run) => run.reviews.some((review) => review.reviewer.kind === "automated"))) {
    kinds.push("automated");
  }
  return kinds.map((kind) => {
    const counted = runs
      .filter(
        (run) =>
          run.cleanNow && run.upstreamMisses.length === 0 && run.review?.reviewer.kind === kind,
      )
      .map((run) => ({ run, outcome: outcomeOf(run) }))
      .filter(({ outcome }) => outcome.kind !== "dropped");
    const agreed = counted.filter(({ outcome }) => outcome.kind === "agreed");
    const approvers = new Map<string, number>();
    for (const { run } of agreed) {
      const approver = run.review?.reviewer.name ?? "";
      approvers.set(approver, (approvers.get(approver) ?? 0) + 1);
    }
    const disagreed = counted.flatMap(({ run, outcome }): Disagreement[] =>
      outcome.kind === "disagreed"
        ? [
            {
              runId: run.start.runId,
              startedAt: run.start.at,
              action: outcome.action,
              fields: outcome.fields,
              evidence: run.evidence,
            },
          ]
        : [],
    );
    return {
      reviewer: kind,
      clean: counted.length,
      agreed: agreed.length,
      lowerBound: lowerBound(agreed.length, counted.length),
      live: counted.filter(({ run }) => run.evidence === "live").length,
      replayed: counted.filter(({ run }) => run.evidence === "replayed").length,
      approvers: [...approvers]
        .sort(([a, m], [b, n]) => n - m || compare(a, b))
        .map(([approver, count]) => ({ name: approver, runs: count })),
      disagreed,
      unjudged: inFieldOrder(
        counted.flatMap(({ run }) => [...run.unjudged]),
        fieldOrder,
      ),
    };
  });
}

/** Replayed runs this version judges differently from the one they ran under, in start order. */
function movedRuns(replayed: readonly RunRecord[]): MovedRun[] {
  return replayed
    .filter((run) => run.cleanThen !== run.cleanNow)
    .map((run) => ({
      runId: run.start.runId,
      startedAt: run.start.at,
      version: run.start.contract.version,
      was: run.cleanThen ? "clean" : "findings",
      now: run.cleanNow ? "clean" : "findings",
      findings: (run.judged?.findings ?? []).flatMap((finding) =>
        finding.severity === "info"
          ? []
          : [{ checkId: finding.checkId, severity: finding.severity, path: [...finding.path] }],
      ),
      missing: [...(run.judged?.missing ?? [])],
    }));
}

/**
 * The answers the ledger's judged events recorded at or before the instant, by request key, for
 * every run of the contract under any version: a key names the same request whichever run put
 * it, so one run's answers judge another's identical work.
 */
async function recordedAnswers(
  ledger: ReadonlyLedger,
  name: string,
  atMs: number,
): Promise<ReturnType<typeof answersFromEvents>> {
  const starts = (await ledger.runs()).filter(
    (start) => start.contract.name === name && Date.parse(start.at) <= atMs,
  );
  const events = await Promise.all(starts.map((start) => ledger.events(start.runId)));
  return answersFromEvents(events.flat().filter((event) => Date.parse(event.at) <= atMs));
}

/**
 * The judgment, its questions as a person reads them, and each question's agreement with
 * people's answers: in the evidence's reviews and in each file of blind labels for this
 * version, row by row. A question is named as overruled by the overruled-question reading's
 * default threshold, so the case and stats agree on what "often" is, and as never varying by
 * the unvarying-question reading's, over the evidence's runs.
 */
function caseJudgment(
  contract: AnyContract,
  evidence: readonly RunRecord[],
  answers: AnswersLookup,
  blindLabels: NonNullable<CaseOptions["blindLabels"]>,
): CaseJudgment {
  const judgment = contract.judgment;
  if (judgment === undefined) throw new Error(`${contract.name} has no judgment`);
  const agreement = [
    ...reviewAgreement(
      contract,
      evidence.map((run) => run.events),
      answers,
    ),
    ...blindLabels
      .filter(
        (labels) =>
          labels.contract.name === contract.name && labels.contract.version === contract.version,
      )
      .map((labels) => labelAgreement(contract, labels, answers)),
  ];
  const { minCount, minShare } = DEFAULT_READING_THRESHOLDS.overruledQuestion;
  return {
    model: { ...judgment.model },
    questions: Object.entries(judgment.questions).map(([id, question]) => ({
      id,
      ask: question.ask,
      answers: describeAnswer(question.answer),
      covers: [...question.covers],
    })),
    agreement,
    overruled: agreement
      .filter((row) => row.from !== "automated")
      .flatMap((row) =>
        row.questions.flatMap((question): CaseJudgment["overruled"] => {
          const count = question.overruled.length;
          const of = question.agreed.of;
          if (of === 0 || count < minCount || count / of < minShare) return [];
          return [
            {
              question: question.question,
              from: row.from === "blind_labels" ? "blind_labels" : "reviews",
              ...(row.labeledBy === undefined ? {} : { labeledBy: row.labeledBy }),
              overruled: { count, of },
              ...(question.withinTolerance === undefined
                ? {}
                : { tolerance: question.withinTolerance.tolerance }),
            },
          ];
        }),
      ),
    unvarying: unvaryingAnswers(
      contract,
      evidence.map((run) => ({ runId: run.start.runId, events: run.events })),
      answers,
      DEFAULT_READING_THRESHOLDS.unvaryingQuestion.minRuns,
    ).map(({ question, answer, runIds }) => ({ question, answer, runs: runIds.length })),
  };
}

/**
 * The judged fields whose questions no person has answered, each with those questions. An
 * automated reviewer's answers don't count: the measure is agreement with people. A question
 * any person's row has compared, in reviews or in blind labels, is measured.
 */
function unmeasuredFields(
  judged: readonly string[],
  contract: AnyContract,
  judgment: CaseJudgment,
): NonNullable<Unread["unmeasured"]> {
  const measured = new Set(
    judgment.agreement
      .filter((row) => row.from !== "automated")
      .flatMap((row) => row.questions.filter((q) => q.agreed.of > 0).map((q) => q.question)),
  );
  return judged.flatMap((field) => {
    const questions = Object.entries(contract.judgment?.questions ?? {})
      .filter(([id, question]) => question.covers.includes(field) && !measured.has(id))
      .map(([id]) => id);
    return questions.length === 0 ? [] : [{ field, questions }];
  });
}

/**
 * Each field's covering checks with their severities, the fields a judgment question reads,
 * apart, and the fields nothing checks or reads.
 */
function caseCoverage(contract: AnyContract, covered: ReturnType<typeof coverage>): CaseCoverage {
  const severityOf = (id: string) =>
    id === BUILTIN_CHECKS.extractedMatchesSource.id
      ? BUILTIN_CHECKS.extractedMatchesSource.severity
      : (contract.checks.find((check) => check.id === id)?.severity ?? "blocker");
  return {
    checked: Object.entries(covered.fields)
      .filter(([, ids]) => ids.length > 0)
      .map(([field, ids]) => ({
        field,
        checks: ids.map((id) => ({ id, severity: severityOf(id) })),
      })),
    unchecked: [...covered.unchecked],
    ...(contract.judgment === undefined
      ? {}
      : {
          judged: covered.judged.map((field) => ({
            field,
            questions: Object.entries(contract.judgment?.questions ?? {})
              .filter(([, question]) => question.covers.includes(field))
              .map(([id]) => id),
          })),
        }),
  };
}

/**
 * Who filled the population, from its runs' recorded fields as stats reads them: a client wins
 * over a fulfiller, since the call-out must show whenever a model outside ours could have filled
 * it. A population with no runs yet has only its key to go on.
 */
function sourceOf(runs: readonly RunRecord[], population: string): PopulationSource {
  const first = runs[0]?.start;
  if (first === undefined) return sourceFromKey(population);
  const label = first.label === undefined ? {} : { label: first.label };
  if (first.client !== undefined) {
    const versions = [
      ...new Set(runs.flatMap((run) => (run.start.client ? [run.start.client.version] : []))),
    ];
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

function sourceFromKey(population: string): PopulationSource {
  const labelMatch = / label=(.+)$/.exec(population);
  const label = labelMatch?.[1] === undefined ? {} : { label: labelMatch[1] };
  const client = / client=(\S+)@(\S+)/.exec(population);
  if (client?.[1] !== undefined && client[2] !== undefined) {
    return { kind: "client", name: client[1], major: client[2], ...label, versions: [] };
  }
  const fulfiller = / fulfiller=(\S+)@(\d+)#(\S+)/.exec(population);
  if (fulfiller?.[1] !== undefined && fulfiller[3] !== undefined) {
    return {
      kind: "fulfiller",
      name: fulfiller[1],
      version: Number(fulfiller[2]),
      configHash: fulfiller[3],
      ...label,
    };
  }
  return { kind: "direct", ...label };
}

/**
 * The evidence of the client's previous major version, filling the same contract version under
 * the same label: the closest lower major whose runs, keyed under this major, would be this
 * population. A client's new major can behave differently, so it's shown beside, never pooled.
 */
async function previousMajor(
  ledger: ReadonlyLedger,
  population: string,
  source: Extract<PopulationSource, { kind: "client" }>,
  atMs: number,
  options: CaseOptions,
): Promise<Beside | undefined> {
  const mine = majorOrder(source.major);
  if (mine === undefined) return undefined;
  let best: { population: string; order: readonly [number, number] } | undefined;
  for (const start of await ledger.runs()) {
    if (start.client?.name !== source.name || Date.parse(start.at) > atMs) continue;
    const order = majorOrder(majorOf(start.client.version));
    if (order === undefined || compareOrder(order, mine) >= 0) continue;
    const asThisMajor = populationKey({
      contract: start.contract,
      client: { name: source.name, version: source.major },
      label: start.label,
      fulfiller: start.fulfiller,
    });
    if (asThisMajor !== population) continue;
    if (best === undefined || compareOrder(order, best.order) > 0) {
      best = { population: start.population, order };
    }
  }
  if (best === undefined) return undefined;
  const runs = await readRuns(ledger, best.population, atMs, options);
  const fields = Object.keys(
    options.contracts.find(
      (contract) =>
        contract.name === runs[0]?.start.contract.name &&
        contract.version === runs[0]?.start.contract.version,
    )?.fields ?? {},
  );
  return {
    population: best.population,
    why: "previous_major",
    agreement: agreementRows(runs, fields),
    moved: undefined,
  };
}

/** A major version as numbers, `0.<minor>` included; undefined when it isn't semver. */
function majorOrder(major: string): readonly [number, number] | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(major);
  if (match === null) return undefined;
  return [Number(match[1]), Number(match[2] ?? 0)];
}

function compareOrder(a: readonly [number, number], b: readonly [number, number]): number {
  return a[0] - b[0] || a[1] - b[1];
}

/** The line under the lead: how many clean runs are live and replayed, and why. */
function carryoverLine(
  agreement: readonly AgreementRow[],
  from: readonly { version: number }[],
  version: number,
  stop: Stop | undefined,
  unanswered: number,
): string {
  const live = agreement.reduce((sum, row) => sum + row.live, 0);
  const replayed = agreement.reduce((sum, row) => sum + row.replayed, 0);
  const parts: string[] = [];
  if (from.length > 0) {
    const versions = from.map((earlier) => earlier.version).join(", ");
    parts.push(
      `${live} live and ${replayed} replayed ${plural(live + replayed, "clean run")}. Replayed runs ran under version ${versions} and were judged again under version ${version}; they count because the agent saw the same contract: only checks or code changed.`,
    );
  } else if (stop === undefined) {
    parts.push(
      live === 0
        ? "No clean runs: no earlier version has runs in this population."
        : `${live} ${plural(live, "clean run")}, all live: no earlier version has runs in this population.`,
    );
  } else {
    parts.push(`${live} ${plural(live, "clean run")}, all live.`);
  }
  if (stop?.view === "changed") {
    parts.push(
      `Version ${stop.version}'s runs don't count: the agent saw a different contract (its fields, descriptions or lookups changed), so they're shown beside, never pooled; replay moved ${stop.moved} of its ${stop.runs} reviewed ${plural(stop.runs, "run")}.`,
    );
  } else if (stop?.view === "unknown") {
    parts.push(
      `Version ${stop.version}'s runs don't count: they recorded no agent view and version ${stop.version}'s contract wasn't given, so whether the agent saw the same contract can't be told; give that version's contract to judge them again.`,
    );
  }
  if (unanswered > 0) {
    parts.push(
      `${unanswered} earlier reviewed ${plural(unanswered, "run")} ${unanswered === 1 ? "isn't" : "aren't"} counted: no answers to version ${version}'s judgment were recorded for ${unanswered === 1 ? "it" : "them"}, in the ledger or in the answers given, and a run judged on its checks alone says nothing about the contract's whole rules.`,
    );
  }
  if (stop?.view === "changed" && stop.unanswered > 0) {
    parts.push(
      `Of version ${stop.version}'s runs, ${stop.unanswered} had no answers to version ${version}'s judgment, so replay couldn't say whether ${stop.unanswered === 1 ? "it" : "they"} moved.`,
    );
  }
  return parts.join(" ");
}

/** When the evidence was gathered, and for a client, which of its versions gathered it. */
function recencyOf(evidence: readonly RunRecord[], source: PopulationSource): Recency {
  const byTime = (a: string, b: string) => Date.parse(a) - Date.parse(b);
  const starts = evidence.map((run) => run.start.at).sort(byTime);
  const reviews = evidence.flatMap((run) => run.reviews.map((review) => review.reviewedAt));
  const versions = new Map<string, { runs: number; firstRun: string }>();
  for (const run of evidence) {
    const client = run.start.client;
    if (client === undefined) continue;
    const seen = versions.get(client.version);
    if (seen === undefined) versions.set(client.version, { runs: 1, firstRun: run.start.at });
    else seen.runs += 1;
  }
  return {
    firstRun: starts[0],
    lastRun: starts.at(-1),
    lastReview: reviews.sort(byTime).at(-1),
    callout: source.kind === "client" ? CLIENT_CALLOUT : undefined,
    clientVersions: [...versions]
      .map(([version, seen]) => ({ version, ...seen }))
      .sort((a, b) => byTime(a.firstRun, b.firstRun)),
  };
}

/** Every value a review changed, each linked to its run, in the order they were reviewed. */
function correctionsOf(evidence: readonly RunRecord[]): Correction[] {
  return evidence
    .flatMap((run) =>
      run.reviews.flatMap((review) =>
        review.changes.filter(changesValue).map((change): Correction => {
          const withdrawn = run.withdrawn?.fields.has(topLevel(change.field))
            ? run.withdrawn.reason
            : undefined;
          return {
            runId: run.start.runId,
            startedAt: run.start.at,
            reviewer: { ...review.reviewer },
            reviewedAt: review.reviewedAt,
            field: change.field,
            ...(change.before === undefined ? {} : { before: change.before }),
            after: change.after,
            ...(change.note === undefined ? {} : { note: change.note }),
            evidence: run.evidence,
            ...(withdrawn === undefined ? {} : { withdrawn }),
          };
        }),
      ),
    )
    .sort((a, b) => Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt));
}

function rejectsOf(evidence: readonly RunRecord[]): Reject[] {
  return evidence
    .flatMap((run) =>
      run.reviews
        .filter((review) => review.action === "reject")
        .map(
          (review): Reject => ({
            runId: run.start.runId,
            startedAt: run.start.at,
            reviewer: { ...review.reviewer },
            reviewedAt: review.reviewedAt,
            reason: review.rejectReason ?? "no reason recorded",
            evidence: run.evidence,
          }),
        ),
    )
    .sort((a, b) => Date.parse(a.reviewedAt) - Date.parse(b.reviewedAt));
}

/**
 * Each field's correction rate in windows of `CURVE_WINDOW` reviews, in run start order, per
 * reviewer kind. A review counts for a field when it settled the run from an agent offer that
 * held the field, or settled a value for it, and judged it: a field it didn't judge, or whose
 * label was withdrawn, counts neither as reviewed nor as corrected on that run.
 */
function ratesOf(evidence: readonly RunRecord[], fieldOrder: readonly string[]): FieldRate[] {
  const rates: FieldRate[] = [];
  for (const kind of ["person", "automated"] as const) {
    const settling = evidence.flatMap((run) =>
      run.reviews
        .filter(
          (review) =>
            review.reviewer.kind === kind &&
            review.action !== "reject" &&
            review.acceptedValues !== undefined &&
            review.agentOfferSeq !== undefined,
        )
        .map((review) => ({ run, review })),
    );
    for (const field of fieldOrder) {
      const reviewing = settling.filter(
        ({ run, review }) =>
          !run.unjudged.has(field) &&
          (Object.hasOwn(review.agentValues, field) ||
            Object.hasOwn(review.acceptedValues ?? {}, field)),
      );
      if (reviewing.length === 0) continue;
      const windows: { corrected: number; reviewed: number }[] = [];
      for (let i = 0; i < reviewing.length; i += CURVE_WINDOW) {
        const window = reviewing.slice(i, i + CURVE_WINDOW);
        windows.push({
          corrected: window.filter(({ review }) => review.changedFields.includes(field)).length,
          reviewed: window.length,
        });
      }
      rates.push({ field, reviewer: kind, windows });
    }
  }
  return rates;
}

/** Distinct fields in the contract's order, then any it doesn't declare, by name. */
function inFieldOrder(fields: readonly string[], fieldOrder: readonly string[]): string[] {
  const seen = new Set(fields);
  return [
    ...fieldOrder.filter((field) => seen.has(field)),
    ...[...seen].filter((field) => !fieldOrder.includes(field)).sort(compare),
  ];
}

function topLevel(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

/** Code-unit order, so the case doesn't depend on the machine's locale. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
