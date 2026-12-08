import type { AnswerAgreement, AnswerSource } from "./agreement.ts";
import type { Reading, ReadingKind, Readings } from "./readings/types.ts";
import type {
  BlindLabelStats,
  ChangeKinds,
  FieldStats,
  JudgmentCost,
  PopulationSource,
  PopulationStats,
  Rate,
  StatsReport,
  VersionCurve,
} from "./types.ts";

/** "3 of 4 (75%)", or "none" for 0 of 0, so an empty population never reads as 0%. */
export function formatRate(rate: Rate): string {
  if (rate.of === 0) return "none";
  return `${rate.count} of ${rate.of} (${Math.round((rate.count / rate.of) * 100)}%)`;
}

/** The report as terminal lines: one block per population, then the curves across versions. */
export function formatStats(report: StatsReport): string[] {
  if (report.populations.length === 0) return [`No runs in the ledger at ${report.at}.`];
  const lines = [`Stats at ${report.at}`];
  for (const population of report.populations) lines.push("", ...formatPopulation(population));
  const curves = report.versionCurves.filter((curve) => curve.versions.length > 1);
  if (curves.length > 0) lines.push("", ...formatCurves(curves));
  if (report.blindLabels.length > 0) lines.push("", ...formatBlindLabels(report.blindLabels));
  return lines;
}

function formatPopulation(stats: PopulationStats): string[] {
  const lines = [
    stats.population,
    `  contract  ${stats.contract.name}@${stats.contract.version}`,
    `  source    ${describeSource(stats.source)}`,
  ];
  if (stats.callout !== undefined) lines.push(`  ${stats.callout}`);
  for (const warning of stats.warnings) lines.push(`  warning: ${warning}`);
  const { outcomes } = stats;
  lines.push(
    `  runs      ${stats.runs}, at ${stats.rung}`,
    "",
    "  Outcomes",
    `    settled without review  ${outcomes.settledWithoutReview}`,
    `    settled with its chain  ${outcomes.settledWithChain}`,
    `    settled after review    ${outcomes.settledAfterReview}`,
    `    rejected                ${outcomes.rejected}`,
    `    exhausted               ${outcomes.exhausted}`,
    `    in review               ${outcomes.inReview}`,
    `    still blocked           ${outcomes.stillBlocked}`,
    `    open                    ${outcomes.open}`,
    `    abandoned               ${outcomes.abandoned}`,
    "",
    `  First-offer pass rate     ${formatRate(stats.firstOfferPassRate)}`,
    `  Offers per settlement     ${
      stats.offersPerSettlement === undefined ? "none settled" : round(stats.offersPerSettlement)
    }`,
    `  Reviewed by a person      ${formatRate(stats.reviewRate.person)}`,
    `  Reviewed automatically    ${formatRate(stats.reviewRate.automated)}`,
    `  Labeled cases             ${stats.cases.person} by a person, ${stats.cases.automated} automated`,
    `  Spot-check corrections    ${
      stats.spotChecks === "not_applicable"
        ? "not applicable: never at auto"
        : formatRate(stats.spotChecks)
    }`,
    "",
    "  Findings by check and field",
  );
  if (stats.findings.length === 0) lines.push("    none");
  const checkWidth = Math.max(0, ...stats.findings.map((row) => row.checkId.length));
  const fieldWidth = Math.max(0, ...stats.findings.map((row) => row.field.length));
  for (const row of stats.findings) {
    lines.push(
      `    ${row.severity.padEnd(7)}  ${row.checkId.padEnd(checkWidth)}  ${row.field.padEnd(fieldWidth)}  ${plural(row.findings, "finding")} in ${plural(row.runs, "run")}`,
    );
  }

  lines.push("", "  Fields");
  if (stats.fields.length === 0) lines.push("    none");
  for (const field of stats.fields) lines.push(...formatField(field));

  lines.push("", "  Flag verdicts by a person");
  if (stats.flagVerdicts.length === 0) lines.push("    none");
  for (const { checkId, right, wrong } of stats.flagVerdicts) {
    lines.push(`    ${checkId}  right ${right}, wrong ${wrong}`);
  }

  // Only a judged contract has a judgment to report; others keep their block as it was.
  if (stats.judgmentCost.calls > 0 || stats.answerAgreement.length > 0) {
    lines.push("", ...formatJudgment(stats.judgmentCost, stats.answerAgreement));
  }
  lines.push("", ...formatReadings(stats.readings));
  return lines;
}

/** The judgment's cost, then each question's agreement with reviewers' answers. */
function formatJudgment(cost: JudgmentCost, agreement: readonly AnswerAgreement[]): string[] {
  const lines = ["  Judgment"];
  if (cost.calls === 0) lines.push("    cost                    no calls");
  else {
    lines.push(
      `    cost                    ${usd(cost.totalUsd)} in all, ${usd(cost.perRunUsd)} per run`,
      `    calls                   ${cost.calls} in ${plural(cost.judgedRuns, "run")}: ${cost.cached} from a cache, ${cost.failed} failed`,
    );
  }
  for (const row of agreement) lines.push(...formatAgreement(row, "    "));
  return lines;
}

const AGREEMENT_FROM = {
  person: "answers in a person's reviews",
  automated: "answers in automated reviews",
  blind_labels: "blind labels",
} as const;

/** One row of answers compared with the model, question by question. */
export function formatAgreement(row: AnswerAgreement, indent: string): string[] {
  const by = row.labeledBy === undefined ? "" : ` by ${row.labeledBy} at ${row.labeledAt ?? ""}`;
  const head = `${indent}Agreement with the model, ${AGREEMENT_FROM[row.from]}${by}`;
  // "agreed none" on every question reads like a measured zero; with nothing compared, the
  // agreement isn't low, it's unknown, and a judged field shouldn't look vetted or failed.
  const compared = row.questions.some((question) => question.agreed.of > 0);
  if (!compared && row.unmatched.length === 0) {
    return [`${head}: unmeasured, with no answers to compare yet`];
  }
  const lines = [head];
  const width = Math.max(0, ...row.questions.map((question) => question.question.length));
  for (const question of row.questions) {
    const within =
      question.withinTolerance === undefined
        ? ""
        : ` exactly, ${formatRate(question.withinTolerance.agreed)} within ${question.withinTolerance.tolerance}`;
    lines.push(
      `${indent}  ${question.question.padEnd(width)}  agreed ${formatRate(question.agreed)}${within}`,
    );
  }
  if (row.unmatched.length > 0) {
    lines.push(
      `${indent}  unmatched, no model answers recorded: ${row.unmatched.map(describeAnswerSource).join(", ")}`,
    );
  }
  return lines;
}

function describeAnswerSource(source: AnswerSource): string {
  return source.kind === "review" ? `${source.runId}.${source.reviewSeq}` : shortKey(source.key);
}

function formatBlindLabels(files: readonly BlindLabelStats[]): string[] {
  const lines = ["Blind labels, never pooled with reviews"];
  for (const file of files) {
    lines.push(
      `  ${file.contract.name}@${file.contract.version}`,
      ...formatAgreement(file.agreement, "    "),
    );
  }
  return lines;
}

/** Each reading with the runs behind it, then any reading that couldn't be worked out. */
function formatReadings(readings: Readings): string[] {
  const lines = ["  Readings, suggestions only: none changes the contract by itself"];
  if (readings.found.length === 0) lines.push("    none");
  for (const reading of readings.found) {
    lines.push(`    ${describeReading(reading)}`);
    if (reading.runIds.length > 0) lines.push(`      runs ${reading.runIds.join(", ")}`);
    if (reading.kind === "overruled_question" && reading.keys.length > 0) {
      lines.push(`      labels ${reading.keys.map(shortKey).join(", ")}`);
    }
  }
  for (const { kind, reason } of readings.unread) {
    lines.push(`    not worked out: ${READING_NAMES[kind]}. ${reason}`);
  }
  return lines;
}

const READING_NAMES: Record<ReadingKind, string> = {
  uncovered_field: "fields corrected with no check covering them",
  uncited_correction: "corrections citing facts the lookups lack",
  wrong_flag: "flags reviewers mostly mark wrong",
  overridden_blocker: "blockers people often override",
  rising_spot_checks: "rising corrections in spot checks at auto",
  overruled_question: "judgment questions people often overrule",
  unvarying_question: "judgment questions whose answers never vary",
};

/** An answer as a person reads it: a yes/no answer as yes or no, any other as written. */
export function formatAnswer(answer: boolean | string | number): string {
  if (typeof answer === "boolean") return answer ? "yes" : "no";
  return String(answer);
}

function describeReading(reading: Reading): string {
  switch (reading.kind) {
    case "uncovered_field":
      return `field ${reading.field}: a person corrected it in ${formatRate(reading.corrected)} reviews, and no check covers it`;
    case "uncited_correction":
      return `field ${reading.field}: a person's correction cited no lookup result in ${formatRate(reading.uncited)} runs, so the lookups may lack the fact`;
    case "wrong_flag":
      return `flag ${reading.checkId}: a person marked it wrong in ${formatRate(reading.wrong)} verdicts`;
    case "overridden_blocker":
      return `blocker ${reading.checkId}: a person settled over it in ${formatRate(reading.overridden)} runs that faced it`;
    case "rising_spot_checks":
      return `spot checks at auto: corrections rose from ${formatRate(reading.previous)} to ${formatRate(reading.latest)}`;
    case "overruled_question": {
      const whose =
        reading.from === "reviews"
          ? "a person's answer in review"
          : `${reading.labeledBy ?? "a person"}'s blind labels`;
      return `question ${reading.question}: ${whose} differed from the model's${beyond(reading.tolerance)} in ${formatRate(reading.overruled)} answers; reword it or drop it`;
    }
    case "unvarying_question":
      return `question ${reading.question}: the model answered ${formatAnswer(reading.answer)} in all ${reading.runs} runs read, so it tells no work apart; reword it or drop it`;
  }
}

/**
 * How far apart an overruling answer was, for a question with a tolerance: " by more than 1".
 * Empty at tolerance 0, where any difference overrules and the line reads as it always did.
 */
function beyond(tolerance: number | undefined): string {
  return tolerance === undefined || tolerance === 0 ? "" : ` by more than ${tolerance}`;
}

function describeSource(source: PopulationSource): string {
  const label = source.label === undefined ? "" : `, label ${source.label}`;
  switch (source.kind) {
    case "client":
      return `client ${source.name} ${source.major}${label}, as labeled (versions seen: ${source.versions.join(", ")})`;
    case "fulfiller":
      return `fulfiller ${source.name}@${source.version}#${source.configHash}${label}`;
    case "direct":
      return `run API, no client or fulfiller${label}`;
  }
}

function formatField(field: FieldStats): string[] {
  const corrected = (counts: { reviewed: number; corrected: number }) =>
    formatRate({ count: counts.corrected, of: counts.reviewed });
  const lines = [
    `    ${field.field}`,
    `      corrected by a person   ${corrected(field.person)}`,
    `      corrected automatically ${corrected(field.automated)}`,
    `      supplied-only           ${formatRate(field.suppliedOnly)}`,
    `      changes                 ${describeChanges(field.changes)}`,
  ];
  if (field.curve.length > 0) {
    lines.push(`      curve                   ${field.curve.map(formatRate).join(", ")}`);
  }
  return lines;
}

function describeChanges(changes: ChangeKinds): string {
  const parts: string[] = [];
  if (changes.number.count > 0) {
    const deltas = changes.number.deltas.map((delta) => (delta > 0 ? `+${delta}` : `${delta}`));
    parts.push(`${plural(changes.number.count, "number")} (${deltas.join(", ")})`);
  }
  if (changes.text.count > 0) {
    parts.push(
      `${plural(changes.text.count, "text edit")} (${changes.text.charsChanged.join(", ")} chars)`,
    );
  }
  if (changes.list.count > 0) {
    parts.push(
      `${plural(changes.list.count, "list")} (+${changes.list.added} -${changes.list.removed} items)`,
    );
  }
  if (changes.filled > 0) parts.push(`${changes.filled} filled`);
  if (changes.other > 0) parts.push(`${changes.other} other`);
  return parts.length === 0 ? "none" : parts.join(", ");
}

function formatCurves(curves: readonly VersionCurve[]): string[] {
  const lines = ["Corrected by a person, across versions"];
  for (const curve of curves) {
    const source = curve.source === "" ? "" : ` ${curve.source}`;
    const points = curve.versions.map(
      (point) => `v${point.version} ${formatRate(point.corrected)}`,
    );
    lines.push(`  ${curve.contract}${source}  ${curve.field}  ${points.join(", ")}`);
  }
  return lines;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Dollars to four places: a judgment call can cost a fraction of a cent. */
function usd(value: number): string {
  return `$${value.toFixed(4)}`;
}

/** A request key's first twelve characters, as a case hash is shown. */
function shortKey(key: string): string {
  return key.slice(0, 12);
}

function round(value: number): string {
  return String(Math.round(value * 100) / 100);
}
