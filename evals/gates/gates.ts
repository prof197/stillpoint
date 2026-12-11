import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type AnyContract,
  BUILTIN_CHECKS,
  casesOf,
  type LabeledCase,
  readRunFiles,
  type StoredEvent,
  scoreCase,
} from "stillpoint";
import { z } from "zod";
import type { RunResult } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";
import { hostedVersions, versionKey, versionOf } from "../replay/replay.ts";

/**
 * The gate comparison: each committed agent-eval run's first offer judged again under three
 * gates, each the one before it plus one more stage, against the input's right values.
 *
 * - schema: what structured output guarantees, the shape (the `schema` check) and every scored
 *   field present;
 * - citations: the built-in checks on top, which hold each value to the source it cites;
 * - stillpoint: the contract's own checks on top, the whole of what a run is judged by.
 *
 * Stages run in order and a later one never changes an earlier one's findings, so the three
 * gates are read off one validation. A gate stops an offer when a blocker or flag at a scored
 * field fires in it, the rule the agent-eval cells count by.
 */

export const GATES = ["schema", "citations", "stillpoint"] as const;
export type Gate = (typeof GATES)[number];

/** One run's first offer, judged under the gates. */
export interface FirstOffer {
  readonly contract: string;
  /** The contract version the run ran under, and was judged again under. */
  readonly version: number;
  readonly provider: string;
  readonly model: string;
  readonly runId: string;
  /** Whether its scored values were right. */
  readonly valueRight: boolean;
  /** The first gate that stops it; absent when every gate accepts it. */
  readonly stoppedBy?: Gate;
  /** Whether the offer the run was reviewed on had right scored values. */
  readonly endedRight: boolean;
  /** The checks of the gate that stopped it, each once; empty when no gate stops it. */
  readonly stoppedWith: readonly string[];
  /** Whether any of its citations gives a path starting `result.`, at the result's wrapper. */
  readonly citesResultWrapper: boolean;
}

const count = z.number().int().nonnegative();

export const gateRowSchema = z.strictObject({
  contract: z.string(),
  provider: z.string(),
  model: z.string(),
  /** Runs scored with an offer from the agent. */
  firstOffers: count,
  /** First offers the schema refused, which structured output couldn't have produced. */
  schemaRefused: count,
  /** First offers the schema accepted whose scored values were wrong: what the bar counts. */
  wrongAccepted: count,
  /** Of those, the ones the built-in checks stop. */
  stoppedByCitations: count,
  /** Of those, the ones only the contract's checks stop. */
  stoppedByContract: count,
  /** First offers the schema accepted whose scored values were right. */
  rightAccepted: count,
  /** Of those, the ones the built-in checks object to: false alarms they add. */
  falseAlarmsByCitations: count,
  /** Of those, the ones only the contract's checks object to. */
  falseAlarmsByContract: count,
  /** Runs whose first offer was wrong and drew a finding, and whose reviewed offer was right. */
  fixedAfterFinding: count,
});
export type GateRow = z.output<typeof gateRowSchema>;

export const barSchema = z.strictObject({
  minWrongFirstOffers: count,
  minStoppedShare: z.number().min(0).max(1),
  maxFalseAlarmShare: z.number().min(0).max(1),
});
export type Bar = z.output<typeof barSchema>;

export const verdictSchema = z.discriminatedUnion("kind", [
  /**
   * Too few schema misses for the bar to apply. The false alarms are still counted, so the
   * verdict never reports the misses without them.
   */
  z.strictObject({
    kind: z.literal("too_few"),
    wrongAccepted: count,
    rightAccepted: count,
    falseAlarms: count,
  }),
  z.strictObject({
    kind: z.enum(["cleared", "missed"]),
    wrongAccepted: count,
    stopped: count,
    rightAccepted: count,
    falseAlarms: count,
    /** Each condition on its own, so a miss says which. */
    stopsEnough: z.boolean(),
    fewFalseAlarms: z.boolean(),
  }),
]);
export type Verdict = z.output<typeof verdictSchema>;

export const gateReportSchema = z.strictObject({
  bar: barSchema,
  rows: z.array(gateRowSchema),
  total: gateRowSchema,
  verdict: verdictSchema,
  /** Scored results whose run has no agent offer to judge, as when the agent never offered. */
  withoutOffer: count,
  /**
   * Scored results whose run started under a contract version no example keeps, so they're left
   * out rather than judged under another version.
   */
  notReplayable: count,
  /** Scored results whose right values hold no field, so no offer of theirs is right or wrong. */
  nothingScored: count,
  /**
   * The false alarms by the checks of the gate that raised them: each right first offer a gate
   * stopped counts once for each of that gate's checks that objected to it.
   */
  falseAlarmChecks: z.record(z.string(), count),
  /** Citation false alarms whose offer gave a path starting `result.`, at the result's wrapper. */
  citationFalseAlarmsAtWrapper: count,
});
export type GateReport = z.output<typeof gateReportSchema>;

export interface GateOptions {
  readonly results: readonly RunResult[];
  /** Holds `<contract>/<run id>.jsonl`, one committed ledger per run. */
  readonly ledgersDir: string;
  readonly contracts: readonly AnyContract[];
  readonly bar: Bar;
}

/**
 * The comparison over every scored result, grouped by contract, provider and model; by contract
 * version too, as `name@version`, where the results hold more than one version of a contract.
 * Each run is judged under the version it ran under.
 */
export function compareGates({ results, ledgersDir, contracts, bar }: GateOptions): GateReport {
  const hosted = hostedVersions(contracts);
  const runs = new Map<string, readonly StoredEvent[]>();
  for (const name of new Set(results.map((result) => result.contract))) {
    const dir = join(ledgersDir, name);
    if (!existsSync(dir)) continue;
    for (const events of readRunFiles(dir)) runs.set(`${name}/${events[0]?.runId}`, events);
  }

  const offers: FirstOffer[] = [];
  let withoutOffer = 0;
  let notReplayable = 0;
  let nothingScored = 0;
  for (const result of results) {
    if (result.outcome.kind !== "scored") continue;
    if (Object.keys(result.right).length === 0) {
      nothingScored += 1;
      continue;
    }
    const events = runs.get(`${result.contract}/${result.runId}`);
    if (events === undefined) {
      throw new Error(`${result.contract} ${result.runId}: no run file to judge`);
    }
    const contract = hosted.get(versionKey(result.contract, versionOf(events)));
    if (contract === undefined) {
      notReplayable += 1;
      continue;
    }
    const offer = firstOffer(contract, result, events);
    if (offer === undefined) withoutOffer += 1;
    else offers.push(offer);
  }

  const versions = new Map<string, Set<number>>();
  for (const offer of offers) {
    versions.set(offer.contract, (versions.get(offer.contract) ?? new Set()).add(offer.version));
  }
  const labelOf = (offer: FirstOffer) =>
    (versions.get(offer.contract)?.size ?? 0) > 1
      ? versionKey(offer.contract, offer.version)
      : offer.contract;
  const rows = new Map<string, GateRow>();
  const total = emptyRow("Total", "", "");
  for (const offer of offers) {
    const label = labelOf(offer);
    const key = JSON.stringify([label, offer.provider, offer.model]);
    const row = rows.get(key) ?? emptyRow(label, offer.provider, offer.model);
    rows.set(key, row);
    for (const into of [row, total]) tally(into, offer);
  }
  const sorted = [...rows.values()].sort(
    (a, b) =>
      byCodePoint(a.contract, b.contract) ||
      byCodePoint(a.provider, b.provider) ||
      byCodePoint(a.model, b.model),
  );
  const falseAlarmChecks: Record<string, number> = {};
  let citationFalseAlarmsAtWrapper = 0;
  for (const offer of offers) {
    if (!offer.valueRight || offer.stoppedBy === undefined || offer.stoppedBy === "schema")
      continue;
    for (const checkId of offer.stoppedWith) {
      falseAlarmChecks[checkId] = (falseAlarmChecks[checkId] ?? 0) + 1;
    }
    if (offer.stoppedBy === "citations" && offer.citesResultWrapper)
      citationFalseAlarmsAtWrapper += 1;
  }
  return {
    bar,
    rows: sorted,
    total,
    verdict: verdictOf(total, bar),
    withoutOffer,
    notReplayable,
    nothingScored,
    falseAlarmChecks: Object.fromEntries(
      Object.entries(falseAlarmChecks).sort(([a, x], [b, y]) => y - x || byCodePoint(a, b)),
    ),
    citationFalseAlarmsAtWrapper,
  };
}

/**
 * A run's first offer from the agent, judged as its case would be at that moment: the draft
 * the offer made, the lookups recorded before it and the text supplied with it.
 */
export function firstOffer(
  contract: AnyContract,
  result: RunResult,
  events: readonly StoredEvent[],
): FirstOffer | undefined {
  const { outcome } = result;
  if (outcome.kind !== "scored") return undefined;
  const reviewed = casesOf(events).find((labeled) => labeled.reviewSeq === outcome.reviewSeq);
  const first = events.find(
    (event): event is Extract<StoredEvent, { type: "offer_made" }> =>
      event.type === "offer_made" && event.by.kind === "agent",
  );
  if (reviewed === undefined || first === undefined) return undefined;
  const atFirst: LabeledCase = {
    ...reviewed,
    agentOfferSeq: first.seq,
    agentValues: first.draft.values,
    agentCitations: first.draft.citations,
    lookups: events.flatMap((event) =>
      event.type === "lookup_called" && event.seq < first.seq
        ? [{ lookup: event.lookup, args: event.args, result: event.result }]
        : [],
    ),
    supplied: first.supplied.map(({ sourceId, content }) => ({ sourceId, content })),
  };
  const score = scoreCase(contract, atFirst, result.right, {
    ...(result.unscoredParts !== undefined && { unscoredParts: result.unscoredParts }),
    ...(result.match !== undefined && { match: result.match }),
  });
  const scored = new Set(Object.keys(result.right));
  const kinds = new Set(
    score.objections.map((finding) =>
      finding.checkId === BUILTIN_CHECKS.schema.id ? "schema" : finding.checkKind,
    ),
  );
  const stoppedBy: Gate | undefined =
    kinds.has("schema") || score.missing.some((field) => scored.has(field))
      ? "schema"
      : kinds.has("builtin")
        ? "citations"
        : kinds.has("contract")
          ? "stillpoint"
          : undefined;
  return {
    contract: result.contract,
    version: contract.version,
    provider: result.provider,
    model: result.model,
    runId: result.runId,
    valueRight: score.valueRight,
    ...(stoppedBy !== undefined && { stoppedBy }),
    endedRight: outcome.wrongFields.length === 0,
    stoppedWith:
      stoppedBy === undefined
        ? []
        : [
            ...new Set(
              score.objections
                .filter((finding) =>
                  stoppedBy === "schema"
                    ? finding.checkId === BUILTIN_CHECKS.schema.id
                    : finding.checkKind === (stoppedBy === "citations" ? "builtin" : "contract"),
                )
                .map((finding) => finding.checkId),
            ),
          ].sort(byCodePoint),
    citesResultWrapper: Object.values(first.draft.citations).some((list) =>
      list.some((citation) => citation.at?.startsWith("result.") === true),
    ),
  };
}

function tally(row: GateRow, offer: FirstOffer): void {
  row.firstOffers += 1;
  if (offer.stoppedBy === "schema") {
    row.schemaRefused += 1;
  } else if (offer.valueRight) {
    row.rightAccepted += 1;
    if (offer.stoppedBy === "citations") row.falseAlarmsByCitations += 1;
    if (offer.stoppedBy === "stillpoint") row.falseAlarmsByContract += 1;
  } else {
    row.wrongAccepted += 1;
    if (offer.stoppedBy === "citations") row.stoppedByCitations += 1;
    if (offer.stoppedBy === "stillpoint") row.stoppedByContract += 1;
  }
  if (!offer.valueRight && offer.stoppedBy !== undefined && offer.endedRight) {
    row.fixedAfterFinding += 1;
  }
}

/**
 * The committed bar, read against every provider and tier together. Below its minimum of wrong
 * first offers the schema accepted, no share means anything, so it says so instead.
 */
export function verdictOf(total: GateRow, bar: Bar): Verdict {
  const wrongAccepted = total.wrongAccepted;
  const falseAlarms = total.falseAlarmsByCitations + total.falseAlarmsByContract;
  if (wrongAccepted < bar.minWrongFirstOffers) {
    return { kind: "too_few", wrongAccepted, rightAccepted: total.rightAccepted, falseAlarms };
  }
  const stopped = total.stoppedByCitations + total.stoppedByContract;
  // Compared as counts, so a share on the line isn't lost to float rounding.
  const stopsEnough = stopped >= bar.minStoppedShare * wrongAccepted - 1e-9;
  const fewFalseAlarms = falseAlarms <= bar.maxFalseAlarmShare * total.rightAccepted + 1e-9;
  return {
    kind: stopsEnough && fewFalseAlarms ? "cleared" : "missed",
    wrongAccepted,
    stopped,
    rightAccepted: total.rightAccepted,
    falseAlarms,
    stopsEnough,
    fewFalseAlarms,
  };
}

function emptyRow(contract: string, provider: string, model: string): GateRow {
  return {
    contract,
    provider,
    model,
    firstOffers: 0,
    schemaRefused: 0,
    wrongAccepted: 0,
    stoppedByCitations: 0,
    stoppedByContract: 0,
    rightAccepted: 0,
    falseAlarmsByCitations: 0,
    falseAlarmsByContract: 0,
    fixedAfterFinding: 0,
  };
}

/** The report as Markdown: the table, then the bar's verdict and the caveats it carries. */
export function renderGates(report: GateReport): string {
  const { rows, total, verdict, bar } = report;
  const header = [
    "Contract",
    "Provider",
    "Model",
    "First offers",
    "Schema refused",
    "Passed the schema, still wrong",
    "Stopped by citations",
    "Stopped by contract checks",
    "Passed the schema, right",
    "False alarms, citations",
    "False alarms, contract checks",
    "Fixed after a finding",
  ];
  const cells = (row: GateRow) => [
    row.contract === "Total" ? "**Total**" : row.contract,
    row.provider,
    row.model,
    ...[
      row.firstOffers,
      row.schemaRefused,
      row.wrongAccepted,
      row.stoppedByCitations,
      row.stoppedByContract,
      row.rightAccepted,
      row.falseAlarmsByCitations,
      row.falseAlarmsByContract,
      row.fixedAfterFinding,
    ].map(String),
  ];
  const table =
    rows.length === 0
      ? "_No scored agent-eval runs to compare yet._"
      : markdownTable(header, [...rows.map(cells), cells(total)], 3);
  const share = (n: number) => `${Math.round(n * 100)}%`;
  const allowed = (falseAlarms: number, right: number) =>
    falseAlarms <= bar.maxFalseAlarmShare * right + 1e-9 ? "within" : "more than";
  const wrapper = report.citationFalseAlarmsAtWrapper;
  const verdictLines =
    verdict.kind === "too_few"
      ? [
          `**Too few errors to judge; the inputs were too easy.** ${verdict.wrongAccepted} first offers passed the schema and were still wrong, across all providers and tiers, short of the ${bar.minWrongFirstOffers} the bar needs. Beside them, the gates beyond the schema raised false alarms on ${verdict.falseAlarms} of the ${verdict.rightAccepted} first offers that passed the schema and were right, ${allowed(verdict.falseAlarms, verdict.rightAccepted)} the ${share(bar.maxFalseAlarmShare)} the bar allows${wrapper > 0 ? `; ${wrapper} of them came from citations whose path starts with \`result.\`` : ""}.`,
        ]
      : [
          `**${verdict.kind === "cleared" ? "Cleared" : "Missed"}.** ${verdict.wrongAccepted} first offers passed the schema and were still wrong, across all providers and tiers.`,
          `- The gates beyond the schema stopped ${verdict.stopped} of them; the bar asks for at least ${share(bar.minStoppedShare)}: ${verdict.stopsEnough ? "met" : "not met"}.`,
          `- They raised false alarms on ${verdict.falseAlarms} of the ${verdict.rightAccepted} first offers that passed the schema and were right; the bar allows at most ${share(bar.maxFalseAlarmShare)}: ${verdict.fewFalseAlarms ? "met" : "not met"}.`,
        ];
  return [
    table,
    ...(report.withoutOffer > 0
      ? [
          `${report.withoutOffer === 1 ? "1 scored run" : `${report.withoutOffer} scored runs`} had no offer from the agent to judge and ${report.withoutOffer === 1 ? "is" : "are"} left out.`,
        ]
      : []),
    ...(report.nothingScored > 0
      ? [
          `${report.nothingScored === 1 ? "1 scored run has" : `${report.nothingScored} scored runs have`} no scored field left, every label of ${report.nothingScored === 1 ? "its" : "their"} input withdrawn, so ${report.nothingScored === 1 ? "it is" : "they are"} left out: no offer of ${report.nothingScored === 1 ? "its" : "theirs"} can be right or wrong.`,
        ]
      : []),
    ...(report.notReplayable > 0
      ? [
          `${report.notReplayable === 1 ? "1 scored run" : `${report.notReplayable} scored runs`} ran under a contract version no example keeps and ${report.notReplayable === 1 ? "is" : "are"} left out, never judged under another version.`,
        ]
      : []),
    ...falseAlarmLines(report),
    verdictLines.join("\n"),
    "Caveats: the offers came from agents asked to cite and shown the full tools, so an agent asked only for schema-valid output might behave differently; and the inputs and the checks were both written for these examples.",
  ].join("\n\n");
}

/** Padded as a Markdown formatter lays it out; columns from `firstNumber` on align right. */
function markdownTable(header: string[], rows: string[][], firstNumber: number): string {
  const widths = header.map((title, i) =>
    Math.max(3, title.length, ...rows.map((row) => (row[i] ?? "").length)),
  );
  const line = (cells: readonly string[]) =>
    `| ${widths
      .map((width, i) => {
        const cell = cells[i] ?? "";
        return i >= firstNumber ? cell.padStart(width) : cell.padEnd(width);
      })
      .join(" | ")} |`;
  const rule = `| ${widths
    .map((width, i) => (i >= firstNumber ? `${"-".repeat(width - 1)}:` : "-".repeat(width)))
    .join(" | ")} |`;
  return [line(header), rule, ...rows.map(line)].join("\n");
}

/** The checks behind the false alarms, and how many citation alarms cite the result's wrapper. */
function falseAlarmLines(report: GateReport): string[] {
  const checks = Object.entries(report.falseAlarmChecks);
  if (checks.length === 0) return [];
  const byCitations = report.total.falseAlarmsByCitations;
  return [
    [
      "False alarms by the checks of the gate that raised them, each counted once per offer:",
      "",
      ...checks.map(([checkId, n]) => `- \`${checkId}\`: ${n}`),
    ].join("\n"),
    `Of the ${byCitations === 1 ? "1 citation false alarm" : `${byCitations} citation false alarms`}, ${report.citationFalseAlarmsAtWrapper} came from offers citing a path that starts with \`result.\`, at the wrapper a client shows around a lookup's result.`,
  ];
}
