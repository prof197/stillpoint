import {
  type AgreementRow,
  type AnswersLookup,
  type AnyContract,
  type BlindLabels,
  buildCase,
  caseHash,
  formatAnswer,
  type LedgerEvent,
  MemoryLedger,
  type PromotionCase,
  readOnly,
} from "stillpoint";
import { z } from "zod";
import { loadReplays, readReplayAgents } from "../agent/replay-files.ts";
import type { RunResult } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";
import { type CommittedRun, readLedgers } from "../replay/replay.ts";

/** The agreement level the summary names the clean runs for, from the case's own table. */
const NAMED_LEVEL = 0.95;

const rowSchema = z.strictObject({
  clean: z.number().int().nonnegative(),
  agreed: z.number().int().nonnegative(),
  lowerBound: z.number().optional(),
});

const populationSchema = z.strictObject({
  population: z.string().min(1),
  contract: z.string().min(1),
  version: z.number().int().positive(),
  provider: z.string().min(1),
  model: z.string().min(1),
  /**
   * Runs that reached a review, and runs a provider error left unfinished whose input no later
   * attempt finished, counted as the results table counts them.
   */
  finished: z.number().int().nonnegative(),
  unfinished: z.number().int().nonnegative(),
  /** The hash `promote` would be given to decide on this case. */
  caseHash: z.string().regex(/^[0-9a-f]{64}$/),
  people: rowSchema,
  automated: rowSchema.optional(),
  /** What in the case bears toward promotion, and what against it, each read from the case. */
  for: z.array(z.string()),
  against: z.array(z.string()),
  /** The case's own line on what its runs rest on, live or replayed. */
  carryover: z.string().min(1),
});

export const promotionReportSchema = z.strictObject({
  /** The instant every case was read at: the last event in the committed ledgers. */
  at: z.string().min(1),
  populations: z.array(populationSchema),
});

export type PopulationSummary = z.output<typeof populationSchema>;
export type PromotionReport = z.output<typeof promotionReportSchema>;

export interface PromotionOptions {
  readonly results: readonly RunResult[];
  readonly ledgersDir: string;
  readonly contracts: readonly AnyContract[];
  /**
   * The judgment's answers by request key beyond the ledgers' own, such as the committed cache,
   * so runs recorded before their contract had a judgment can be judged again without a call.
   */
  readonly answers?: AnswersLookup;
  /** People's blind answers to judgment questions, shown in their version's cases. */
  readonly blindLabels?: readonly BlindLabels[];
  /**
   * The committed replays of the eval cases, if any: each case reads its population's latest
   * pass as its own row, never pooled with the live runs.
   */
  readonly replaysDir?: string;
}

export interface PromotionCases {
  readonly report: PromotionReport;
  /** Each population's case in full, in the report's order. */
  readonly cases: readonly PromotionCase[];
}

/**
 * Every population's promotion case, built from the committed agent-eval ledgers alone and read
 * at the last instant they record, so the cases come out the same on every machine. The labels
 * the evals withdrew after their runs, and the parts their reviewer had no right value for, come
 * from the committed results, since those runs were reviewed before a review could name them.
 *
 * A population whose contract has a later version among the contracts also gets the latest
 * version's case, though no run was recorded under it: that's the population a person would
 * promote, and its case carries the earlier runs over through replay when the agent's view held.
 */
export async function promotionCases({
  results,
  ledgersDir,
  contracts,
  answers,
  blindLabels,
  replaysDir,
}: PromotionOptions): Promise<PromotionCases> {
  const { runs, errors } = readLedgers(ledgersDir);
  if (errors.length > 0) {
    throw new Error(
      `The committed ledgers can't be read: ${errors.map((e) => `${e.contract}/${e.runId ?? ""} ${e.problem}`).join("; ")}`,
    );
  }
  const ledger = await loaded(runs);
  if (replaysDir !== undefined) await loadReplays(replaysDir, ledger);
  // Read once the last pass is recorded too, so its row is part of the case.
  const passes = await ledger.replayRecords();
  const at = [lastInstant(runs), ...passes.map((record) => record.at)].reduce((a, b) =>
    Date.parse(b) > Date.parse(a) ? b : a,
  );
  const byRun = new Map(results.map((result) => [result.runId, result]));

  const populations = new Map<
    string,
    Pick<RunResult, "population" | "contract" | "provider" | "model">
  >();
  for (const result of results) {
    if (!populations.has(result.population)) populations.set(result.population, result);
  }
  // A pass by an agent with no live runs on its contract is the evidence its case rests on.
  const agents = replaysDir === undefined ? {} : readReplayAgents(replaysDir);
  for (const record of passes) {
    const population = record.population.replace(/ replay$/, "");
    if (populations.has(population)) continue;
    const agent = agents[record.fulfiller.configHash];
    if (agent === undefined) {
      throw new Error(`No agent is named for the pass on ${record.population}`);
    }
    populations.set(population, { population, contract: record.contract.name, ...agent });
  }
  for (const result of [...populations.values()]) {
    const later = latestKey(result.population, contracts);
    if (later !== undefined && !populations.has(later)) {
      populations.set(later, { ...result, population: later });
    }
  }
  const ordered = [...populations.values()].sort(
    (a, b) =>
      byCodePoint(a.contract, b.contract) ||
      versionIn(a.population) - versionIn(b.population) ||
      byCodePoint(a.provider, b.provider) ||
      byCodePoint(a.model, b.model),
  );

  const cases: PromotionCase[] = [];
  const summaries: PopulationSummary[] = [];
  for (const first of ordered) {
    const shown = await buildCase(readOnly(ledger), first.population, {
      contracts,
      at,
      withdrawn: (runId) => byRun.get(runId)?.withdrawn,
      unjudged: (runId) => unjudgedOf(byRun.get(runId)),
      ...(answers === undefined ? {} : { answers }),
      ...(blindLabels === undefined ? {} : { blindLabels }),
    });
    cases.push(shown);
    const mine = results.filter((result) => result.population === first.population);
    const finishedInputs = new Set(
      mine.filter((result) => result.outcome.kind === "scored").map((result) => result.inputId),
    );
    const finished = mine.filter((result) => result.outcome.kind === "scored").length;
    const unfinished = mine.filter(
      (result) => result.outcome.kind === "unfinished" && !finishedInputs.has(result.inputId),
    ).length;
    const read = readCase(shown);
    summaries.push({
      population: shown.population,
      contract: shown.contract.name,
      version: shown.contract.version,
      provider: first.provider,
      model: first.model,
      finished,
      unfinished,
      caseHash: caseHash(shown),
      ...read,
      // A later version with no runs of its own rests on replay alone, which its carryover says.
      against:
        finished === 0 && mine.length > 0
          ? [
              `All ${count(unfinished, "run was", "runs were")} left unfinished by provider errors, so none was reviewed.`,
              ...read.against,
            ]
          : read.against,
    });
  }
  return { report: { at, populations: summaries }, cases };
}

/**
 * What the case shows for and against promotion, each a sentence read from the case. Nothing
 * here weighs them: no rate or threshold decides a promotion, a person does, so the summary only
 * puts the case's own evidence where it can be read at a glance.
 */
export function readCase(
  shown: PromotionCase,
): Pick<PopulationSummary, "people" | "automated" | "for" | "against" | "carryover"> {
  const people = shown.agreement.find((row) => row.reviewer === "person");
  const automated = shown.agreement.find((row) => row.reviewer === "automated");
  const pros: string[] = [];
  const cons: string[] = [];
  const named = shown.ruleOfThree.find((row) => row.agreement === NAMED_LEVEL);
  if (named === undefined) throw new Error(`The case's table has no row for ${NAMED_LEVEL}`);
  const boundSentence = (row: AgreementRow): string => {
    const bound = row.lowerBound === undefined ? "no bound" : percent(row.lowerBound);
    return `agreement is at least ${bound} at 95% confidence, where ${percent(NAMED_LEVEL)} takes ${named.cleanRuns} clean runs, all agreed`;
  };

  const anyClean = shown.agreement.some((row) => row.clean > 0);
  if (people === undefined || people.clean === 0) {
    cons.push(
      automated === undefined || automated.clean === 0
        ? "No person reviewed a clean run, so there's no agreement to read."
        : "No person reviewed a clean run: the agreement is the automated reviewer's alone, against right values labeled before the runs, and never pooled with a person's.",
    );
  }
  for (const row of [people, automated]) {
    if (row === undefined || row.clean === 0) continue;
    const who = row.reviewer === "person" ? "people" : "the automated reviewer";
    if (row.disagreed.length === 0) {
      pros.push(
        `Every one of ${row.clean} clean runs was approved unchanged by ${who}; ${boundSentence(row)}.`,
      );
    } else {
      cons.push(
        `${row.disagreed.length} of ${row.clean} clean runs were corrected or rejected by ${who} (${disagreedFields(row)}), and auto would have settled them as the agent left them; ${boundSentence(row)}.`,
      );
    }
  }
  if (automated !== undefined && !anyClean) {
    cons.push("No reviewed run was clean, so auto would have settled none of them.");
  }

  const unjudged = shown.unread.unjudged.filter((entry) => entry.fields.length > 0);
  // With no clean run, no review was read for what it judged, so only the checks can be named.
  if (!anyClean) {
    if (shown.unread.unchecked.length > 0) {
      cons.push(`Auto would settle fields no check covers: ${shown.unread.unchecked.join(", ")}.`);
    }
  } else if (
    shown.unread.unchecked.length === 0 &&
    unjudged.length === 0 &&
    // An unmeasured judgment is read against promotion below, so it can't also read as judged.
    (shown.unread.unmeasured ?? []).length === 0
  ) {
    pros.push("Every field is checked by a check and judged by the reviews that count.");
  } else {
    const parts = [
      ...(shown.unread.unchecked.length === 0
        ? []
        : [`checked by nothing: ${shown.unread.unchecked.join(", ")}`]),
      ...unjudged.map(
        (entry) =>
          `not judged by ${entry.reviewer === "person" ? "people" : "the automated reviewer"}: ${entry.fields.join(", ")}`,
      ),
    ];
    // Fields left only by an unmeasured judgment leave no part: its own line below says so.
    if (parts.length > 0) cons.push(`Auto would settle fields unread (${parts.join("; ")}).`);
  }
  const replay = shown.replay;
  if (replay !== undefined) {
    // Its own row: what the replays agreed on bears beside the live runs, never added to them.
    const scored = replay.clean - replay.waiting;
    const sentence = `Replayed ${replay.replayed} captured cases: ${replay.agreed} of ${scored} clean replays matched the accepted values, by the automated reviewer, in a row of their own`;
    if (scored > 0 && replay.disagreed.length === 0) pros.push(`${sentence}.`);
    else {
      cons.push(
        `${sentence}${replay.disagreed.length === 0 ? "" : `; ${replay.disagreed.length} differed (${replayFields(replay.disagreed)})`}.`,
      );
    }
  }
  if (shown.moved.length > 0) {
    cons.push(
      `${count(shown.moved.length, "earlier run", "earlier runs")} moved when judged again under this version: ${shown.moved.map((run) => run.runId).join(", ")}.`,
    );
  }
  for (const beside of shown.beside) {
    const row = beside.agreement.find((r) => r.reviewer === "automated") ?? beside.agreement[0];
    const moved =
      beside.moved === undefined
        ? ""
        : `; judged again under this version, ${count(beside.moved, "of its reviewed runs moves", "of its reviewed runs move")}`;
    cons.push(
      `${beside.population.split(" ")[0]} is shown beside, never pooled, because ${beside.why === "previous_version" ? "the agent's view changed since that version" : "it's the client's previous major version"}${row === undefined ? "" : `: ${row.agreed} of ${row.clean} clean runs agreed there`}${moved}.`,
    );
  }
  const withdrawn = shown.corrections.filter((correction) => correction.withdrawn !== undefined);
  if (withdrawn.length > 0) {
    pros.push(
      `${count(withdrawn.length, "correction was", "corrections were")} made against labels withdrawn after the run; the case shows ${withdrawn.length === 1 ? "it and doesn't count it" : "them and counts none"}.`,
    );
  }
  if (shown.rejects.length > 0) {
    cons.push(`${count(shown.rejects.length, "run was", "runs were")} rejected, each a failure.`);
  }
  readJudgment(shown, pros, cons);

  return {
    people: rowOf(people),
    ...(automated === undefined ? {} : { automated: rowOf(automated) }),
    for: pros,
    against: cons,
    carryover: shown.carryover.line,
  };
}

/**
 * What the judgment part of the case bears: earlier runs left uncounted for want of answers,
 * and each row of answers compared with the model's, for when it agreed and against when a
 * question was overruled often; and against, each question whose answers never varied.
 */
function readJudgment(shown: PromotionCase, pros: string[], cons: string[]): void {
  const judgment = shown.judgment;
  if (judgment === undefined) return;
  const unanswered = shown.carryover.unanswered ?? 0;
  if (unanswered > 0) {
    cons.push(
      `${count(unanswered, "earlier run isn't", "earlier runs aren't")} counted: no answers to the judgment were recorded for ${unanswered === 1 ? "it" : "them"}.`,
    );
  }
  const measured = judgment.agreement.some((row) =>
    row.questions.some((question) => question.agreed.of > 0),
  );
  if (!measured) {
    // Until someone answers, how far the model's answers can be trusted isn't known; saying
    // nothing would let a judged field read as settled.
    cons.push(
      "The judgment's agreement with people is unmeasured: no review or blind label has answered its questions yet.",
    );
  }
  for (const row of judgment.agreement) {
    const compared = row.questions.filter((question) => question.agreed.of > 0);
    if (compared.length === 0) continue;
    const who =
      row.from === "blind_labels"
        ? `${row.labeledBy ?? "A person"}'s blind labels`
        : row.from === "person"
          ? "People's answers in review"
          : "The automated reviewer's answers";
    // A scale's answers within its tolerance agree by its own terms, so both counts are shown.
    const perQuestion = compared
      .map((question) => {
        const within = question.withinTolerance;
        const near =
          within === undefined
            ? ""
            : ` (${within.agreed.count}/${within.agreed.of} within ${within.tolerance})`;
        return `${question.question} ${question.agreed.count}/${question.agreed.of}${near}`;
      })
      .join(", ");
    const overruled = judgment.overruled
      .filter(
        (entry) =>
          (entry.from === "blind_labels") === (row.from === "blind_labels") &&
          entry.labeledBy === row.labeledBy &&
          row.from !== "automated",
      )
      .map((entry) => entry.question);
    const sentence = `${who} agreed with the model's per question: ${perQuestion}`;
    if (overruled.length === 0) pros.push(`${sentence}.`);
    else {
      cons.push(`${sentence}; overruled often enough to reword or drop: ${overruled.join(", ")}.`);
    }
  }
  // A question that tells no work apart vets nothing, however well people agree with it.
  for (const entry of judgment.unvarying) {
    cons.push(
      `The model answered ${entry.question} ${formatAnswer(entry.answer)} in all ${entry.runs} runs, so it tells no work apart: a default to tune.`,
    );
  }
}

function replayFields(disagreed: NonNullable<PromotionCase["replay"]>["disagreed"]): string {
  const counts = new Map<string, number>();
  for (const run of disagreed) {
    for (const field of run.fields) counts.set(field, (counts.get(field) ?? 0) + 1);
  }
  return [...counts].map(([field, count]) => `${field} ${count}`).join(", ");
}

function rowOf(row: AgreementRow | undefined): z.output<typeof rowSchema> {
  if (row === undefined) return { clean: 0, agreed: 0 };
  return {
    clean: row.clean,
    agreed: row.agreed,
    ...(row.lowerBound === undefined ? {} : { lowerBound: round(row.lowerBound) }),
  };
}

function disagreedFields(row: AgreementRow): string {
  const counts = new Map<string, number>();
  for (const run of row.disagreed) {
    const fields = run.action === "reject" ? ["rejected"] : run.fields;
    for (const field of fields) counts.set(field, (counts.get(field) ?? 0) + 1);
  }
  return [...counts].map(([field, count]) => `${field} ${count}`).join(", ");
}

/** The parts a run's reviewer had no right value for: unscored fields and list parts. */
function unjudgedOf(result: RunResult | undefined): string[] | undefined {
  if (result === undefined) return undefined;
  const unscored = result.outcome.kind === "scored" ? result.outcome.unscored : [];
  const withdrawn = new Set(result.withdrawn?.fields ?? []);
  // Withdrawn fields are unjudged already, with their reason; listing them again would hide why.
  const fields = [...unscored, ...(result.unscoredParts ?? [])].filter((f) => !withdrawn.has(f));
  return fields.length === 0 ? undefined : [...new Set(fields)];
}

/** The committed runs in one ledger, each appended in the order it was recorded. */
async function loaded(runs: readonly CommittedRun[]): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  for (const run of runs) {
    for (const { seq: _seq, ...event } of run.events) await ledger.append(event as LedgerEvent);
  }
  return ledger;
}

function lastInstant(runs: readonly CommittedRun[]): string {
  let last: string | undefined;
  for (const run of runs) {
    for (const event of run.events) {
      if (last === undefined || Date.parse(event.at) > Date.parse(last)) last = event.at;
    }
  }
  if (last === undefined) throw new Error("The committed ledgers hold no runs");
  return last;
}

/**
 * The population key under the latest version of its contract among those given, when that's
 * later than its own; the rest of the key (who filled it, the label) stays as it was.
 */
function latestKey(population: string, contracts: readonly AnyContract[]): string | undefined {
  const space = population.indexOf(" ");
  const head = space === -1 ? population : population.slice(0, space);
  const name = head.slice(0, head.lastIndexOf("@"));
  const latest = Math.max(
    ...contracts.filter((contract) => contract.name === name).map((contract) => contract.version),
  );
  if (!(latest > versionIn(population))) return undefined;
  return `${name}@${latest}${space === -1 ? "" : population.slice(space)}`;
}

function versionIn(population: string): number {
  const head = population.split(" ")[0] ?? "";
  return Number(head.slice(head.lastIndexOf("@") + 1));
}

function count(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function percent(value: number): string {
  return `${(Math.round(value * 1000) / 10).toFixed(1)}%`;
}
