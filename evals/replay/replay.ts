import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type AnswersLookup,
  type AnyContract,
  answersFromEvents,
  type CaseScore,
  casesOf,
  readRunFiles,
  type StoredEvent,
  scoreCase,
} from "stillpoint";
import type { RunResult } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";
import { difference, messageOf, pathOf, sameItems } from "./diff.ts";
import { type DriftedOffer, describeDrift, offerDrift } from "./drift.ts";

export type ScoredOutcome = Extract<RunResult["outcome"], { kind: "scored" }>;
export type Objection = ScoredOutcome["objections"][number];

/**
 * A recorded case the current checks score differently: its cell, its wrong or missing fields,
 * or the blockers and flags that object to it.
 */
export interface MovedCase {
  readonly contract: string;
  readonly inputId: string;
  readonly provider: string;
  readonly model: string;
  readonly runId: string;
  readonly recorded: ScoredOutcome;
  readonly current: ScoredOutcome;
  /** Objections the current checks raise that the record doesn't hold. */
  readonly fired: readonly Objection[];
  /** Objections the record holds that the current checks no longer raise. */
  readonly stopped: readonly Objection[];
}

/** A result and the committed runs that don't line up, so nothing can be replayed for it. */
export interface ReplayError {
  readonly contract: string;
  /** Absent when a whole contract folder can't be read. */
  readonly runId?: string;
  readonly problem: string;
}

/**
 * A scored result whose run started under a contract version no example keeps. It's never
 * judged under another version, whose rules it didn't run under, so it keeps its recorded
 * outcome.
 */
export interface NotReplayable {
  readonly contract: string;
  readonly version: number;
  readonly runId: string;
}

export interface ReplayOptions {
  readonly results: readonly RunResult[];
  /** Holds `<contract>/<run id>.jsonl`, one committed ledger per run; may not exist yet. */
  readonly ledgersDir: string;
  readonly contracts: readonly AnyContract[];
}

export interface ReplayReport {
  readonly runFiles: number;
  readonly moved: readonly MovedCase[];
  readonly errors: readonly ReplayError[];
  /** Informational: listed, but it fails nothing on its own. */
  readonly notReplayable: readonly NotReplayable[];
  /** Informational: it fails nothing on its own. */
  readonly drift: readonly DriftedOffer[];
  /**
   * Every result with its outcome as the current checks score it, in the results' order. A
   * result that can't be replayed keeps its recorded outcome, and is among the errors or the
   * results not replayable.
   */
  readonly rescored: readonly RunResult[];
}

export interface CommittedRun {
  /** The contract folder the file is in. */
  readonly contract: string;
  readonly runId: string;
  readonly events: readonly StoredEvent[];
}

/**
 * Scores every recorded case again under the current code of the contract version it ran under,
 * from its committed ledger alone: no model and no lookup is called, since the case holds every
 * lookup result the run recorded. With unchanged checks every outcome comes back as recorded,
 * because the harness scored it with the same `scoreCase`.
 */
export function replay({ results, ledgersDir, contracts }: ReplayOptions): ReplayReport {
  const hosted = hostedVersions(contracts);
  const { runs, errors } = readLedgers(ledgersDir);
  const runsByKey = new Map(runs.map((run) => [keyOf(run.contract, run.runId), run]));
  const claimed = new Set<string>();
  const moved: MovedCase[] = [];
  const notReplayable: NotReplayable[] = [];
  const rescored: RunResult[] = [];

  for (const result of results) {
    const key = keyOf(result.contract, result.runId);
    const fail = (problem: string): void => {
      errors.push({ contract: result.contract, runId: result.runId, problem });
      rescored.push(result);
    };
    if (claimed.has(key)) {
      fail("has more than one result");
      continue;
    }
    claimed.add(key);
    const run = runsByKey.get(key);
    if (run === undefined) {
      fail(`has a result but no run file ${result.contract}/${result.runId}.jsonl`);
      continue;
    }
    const population = run.events[0]?.type === "run_started" ? run.events[0].population : "";
    if (population !== result.population) {
      fail(`is recorded in population ${result.population}, but its run is in ${population}`);
      continue;
    }
    const recorded = result.outcome;
    if (recorded.kind === "unfinished") {
      rescored.push(result);
      continue;
    }
    const version = versionOf(run.events);
    const contract = hosted.get(versionKey(result.contract, version));
    if (contract === undefined) {
      notReplayable.push({ contract: result.contract, version, runId: result.runId });
      rescored.push(result);
      continue;
    }
    const labeled = casesOf(run.events).find((c) => c.reviewSeq === recorded.reviewSeq);
    if (labeled === undefined) {
      fail(`has no review at event ${recorded.reviewSeq} to score`);
      continue;
    }
    let current: ScoredOutcome;
    try {
      current = scoredOutcome(
        recorded.reviewSeq,
        scoreCase(contract, labeled, result.right, {
          ...(result.unscoredParts !== undefined && { unscoredParts: result.unscoredParts }),
          ...(result.match !== undefined && { match: result.match }),
          answers: answersIn(run.events),
        }),
      );
    } catch (error) {
      fail(`can't be scored again: ${messageOf(error)}`);
      continue;
    }
    rescored.push({ ...result, outcome: current });
    if (!sameOutcome(recorded, current)) {
      moved.push({
        contract: result.contract,
        inputId: result.inputId,
        provider: result.provider,
        model: result.model,
        runId: result.runId,
        recorded,
        current,
        fired: difference(current.objections, recorded.objections),
        stopped: difference(recorded.objections, current.objections),
      });
    }
  }

  for (const run of runs) {
    if (!claimed.has(keyOf(run.contract, run.runId))) {
      errors.push({
        contract: run.contract,
        runId: run.runId,
        problem: "has a run file but no result",
      });
    }
  }

  const drift = runs.flatMap((run) => {
    const contract = hosted.get(versionKey(run.contract, versionOf(run.events)));
    return contract === undefined ? [] : offerDrift(contract, run.events);
  });
  return { runFiles: runs.length, moved, errors, notReplayable, drift, rescored };
}

/**
 * The judgment answers a run's own events recorded, by request key: what it was judged on at
 * its submits, so its score counts the same findings the run drew.
 */
export function answersIn(events: readonly StoredEvent[]): AnswersLookup {
  const found = answersFromEvents(events);
  return (key) => found.get(key);
}

/** The contracts by name and version, so a run finds only the version it ran under. */
export function hostedVersions(
  contracts: readonly AnyContract[],
): ReadonlyMap<string, AnyContract> {
  return new Map(
    contracts.map((contract) => [versionKey(contract.name, contract.version), contract]),
  );
}

export function versionKey(name: string, version: number): string {
  return `${name}@${version}`;
}

/** The contract version a run started under; 0, which no contract has, without a start. */
export function versionOf(events: readonly StoredEvent[]): number {
  const [start] = events;
  return start?.type === "run_started" ? start.contract.version : 0;
}

/** The outcome as results.json records it: objections by check and path only. */
export function scoredOutcome(reviewSeq: number, score: CaseScore): ScoredOutcome {
  return {
    kind: "scored",
    reviewSeq,
    cell: score.cell,
    wrongFields: [...score.wrongFields],
    unscored: [...score.unscored],
    objections: score.objections.map(({ checkId, path }) => ({ checkId, path: [...path] })),
    unscoredObjections: score.unscoredObjections.map(({ checkId, path }) => ({
      checkId,
      path: [...path],
    })),
    missing: [...score.missing],
  };
}

function sameOutcome(a: ScoredOutcome, b: ScoredOutcome): boolean {
  return (
    a.cell === b.cell &&
    sameItems(a.wrongFields, b.wrongFields) &&
    sameItems(a.unscored, b.unscored) &&
    sameItems(a.objections, b.objections) &&
    sameItems(a.unscoredObjections, b.unscoredObjections) &&
    sameItems(a.missing, b.missing)
  );
}

/** Every committed run, contract folders in name order; a folder that can't be read is an error. */
export function readLedgers(dir: string): { runs: CommittedRun[]; errors: ReplayError[] } {
  const runs: CommittedRun[] = [];
  const errors: ReplayError[] = [];
  if (!existsSync(dir)) return { runs, errors };
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    byCodePoint(a.name, b.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      if (entry.name.endsWith(".jsonl")) {
        errors.push({ contract: "", problem: `${entry.name} isn't in a contract's folder` });
      }
      continue;
    }
    const contract = entry.name;
    let files: StoredEvent[][];
    try {
      files = readRunFiles(join(dir, contract));
    } catch (error) {
      errors.push({ contract, problem: messageOf(error) });
      continue;
    }
    for (const events of files) {
      const [start] = events;
      if (start?.type !== "run_started") continue; // readRunFiles refuses such a file
      if (start.contract.name !== contract) {
        errors.push({
          contract,
          runId: start.runId,
          problem: `fills ${start.contract.name}, so it belongs in ${start.contract.name}/`,
        });
        continue;
      }
      runs.push({ contract, runId: start.runId, events });
    }
  }
  return { runs, errors };
}

function keyOf(contract: string, runId: string): string {
  return JSON.stringify([contract, runId]);
}

/** One moved case as lines: the case, its cell then and now, and what fires differently. */
export function describeMoved(moved: MovedCase): string[] {
  const { recorded, current } = moved;
  const objection = ({ checkId, path }: Objection) => `${checkId} at ${pathOf(path)}`;
  const fields = (label: string, list: readonly string[]) =>
    list.length === 0 ? [] : [`  ${label}: ${list.join(", ")}`];
  return [
    `${moved.contract} ${moved.inputId} ${moved.provider}/${moved.model} ${moved.runId}: ` +
      `${recorded.cell} → ${current.cell}`,
    ...moved.fired.map((o) => `  newly fires: ${objection(o)}`),
    ...moved.stopped.map((o) => `  stopped firing: ${objection(o)}`),
    // Out of the cell, but each check's work at unscored fields is counted in the table.
    ...difference(current.unscoredObjections, recorded.unscoredObjections).map(
      (o) => `  newly fires at an unscored field: ${objection(o)}`,
    ),
    ...difference(recorded.unscoredObjections, current.unscoredObjections).map(
      (o) => `  stopped firing at an unscored field: ${objection(o)}`,
    ),
    ...fields("newly missing", difference(current.missing, recorded.missing)),
    ...fields("no longer missing", difference(recorded.missing, current.missing)),
    ...fields("newly wrong", difference(current.wrongFields, recorded.wrongFields)),
    ...fields("no longer wrong", difference(recorded.wrongFields, current.wrongFields)),
    // A field the contract gained or lost, or one the right values no longer cover.
    ...fields("newly unscored", difference(current.unscored, recorded.unscored)),
    ...fields("no longer unscored", difference(recorded.unscored, current.unscored)),
  ];
}

export function describeError(error: ReplayError): string {
  const where = [error.contract, error.runId].filter((part) => part).join(" ");
  return where === "" ? error.problem : `${where}: ${error.problem}`;
}

/** The whole report as the command prints it: moved cases, then errors, then drift. */
export function formatReport(report: ReplayReport): string {
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const lines = [
    `Replayed ${count(report.rescored.length, "result", "results")} over ` +
      `${count(report.runFiles, "run file", "run files")}.`,
  ];
  if (report.moved.length === 0) lines.push("No case moved.");
  else {
    lines.push(`${count(report.moved.length, "case", "cases")} moved:`);
    lines.push(...report.moved.flatMap((moved) => describeMoved(moved).map((l) => `  ${l}`)));
  }
  if (report.errors.length > 0) {
    lines.push(`${count(report.errors.length, "error", "errors")}:`);
    lines.push(...report.errors.map((error) => `  ${describeError(error)}`));
  }
  if (report.notReplayable.length > 0) {
    const byVersion = new Map<string, number>();
    for (const { contract, version } of report.notReplayable) {
      const key = versionKey(contract, version);
      byVersion.set(key, (byVersion.get(key) ?? 0) + 1);
    }
    lines.push(
      `${count(report.notReplayable.length, "result", "results")} ran under a contract version no example keeps, so ${report.notReplayable.length === 1 ? "it keeps its" : "they keep their"} recorded outcome, never judged under another version:`,
      ...[...byVersion]
        .sort(([a], [b]) => byCodePoint(a, b))
        .map(([key, n]) => `  ${key}: ${count(n, "result", "results")}`),
    );
  }
  if (report.drift.length > 0) {
    lines.push(
      `${count(report.drift.length, "offer", "offers")} judged differently now ` +
        "(informational; offer drift fails nothing on its own):",
    );
    lines.push(...report.drift.flatMap((offer) => describeDrift(offer).map((l) => `  ${l}`)));
  }
  return lines.join("\n");
}
