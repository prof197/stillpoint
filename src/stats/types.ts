import type { Rung } from "../ledger/index.ts";
import type { AnswerAgreement } from "./agreement.ts";
import type { Readings } from "./readings/types.ts";

/**
 * What `stats` reports, per population. Every number is computed from the ledger alone, read at
 * one instant (`at`), so the same ledger read at the same instant always gives the same report
 * and any figure can be traced to the runs behind it.
 */

/** `count` of `of`; the rate is left to whoever shows it, so an empty population shows 0 of 0. */
export interface Rate {
  readonly count: number;
  readonly of: number;
}

/**
 * Who filled a population's runs. A client we don't control is grouped by its name, its major
 * version and the label, and both are only as the client and the installer reported them, so
 * its stats carry the call-out; runs through the run wrapper are keyed to the fulfiller; runs
 * started through the run API directly have neither.
 */
export type PopulationSource =
  | {
      readonly kind: "client";
      readonly name: string;
      /** The major version, or `0.<minor>` while the major is 0. */
      readonly major: string;
      readonly label?: string;
      /** Every full client version seen, oldest first, so a minor-version change shows. */
      readonly versions: readonly string[];
    }
  | {
      readonly kind: "fulfiller";
      readonly name: string;
      readonly version: number;
      readonly configHash: string;
      readonly label?: string;
    }
  | { readonly kind: "direct"; readonly label?: string };

/**
 * Where each run stands, each run counted once. A run waiting for a person is never abandoned:
 * the wait is the person's. A run neither settled, rejected nor waiting counts as abandoned once
 * its last event is older than its recorded idle limit at the instant stats are read.
 */
export interface OutcomeMix {
  /** Settled on its own submit, with no review of it or of any run it settled with. */
  readonly settledWithoutReview: number;
  /**
   * Settled on its own clean submit, held for its chain, when the chain settled on a review of
   * another of its runs: no one decided this run, but its chain had a review.
   */
  readonly settledWithChain: number;
  readonly settledAfterReview: number;
  readonly rejected: number;
  /** Waiting for a person after reaching its blocked-submit limit. */
  readonly exhausted: number;
  /** Waiting for a person for any other reason. */
  readonly inReview: number;
  /** Its last submit was blocked, and it's still inside its idle limit. */
  readonly stillBlocked: number;
  /** Never submitted, and still inside its idle limit. */
  readonly open: number;
  readonly abandoned: number;
}

/** How often one check fired at one field, over every offer the agent made. */
export interface FindingCount {
  readonly checkId: string;
  readonly checkKind: "builtin" | "contract" | "judgment";
  readonly severity: "blocker" | "flag" | "info";
  /** A top-level field: `balances` for a finding at `balances.alice`. */
  readonly field: string;
  readonly findings: number;
  /** Runs with at least one such finding. */
  readonly runs: number;
}

/** What reviewers changed in one field, by the kind of value it holds. */
export interface ChangeKinds {
  /** Numbers changed, with each change's signed difference, after minus before. */
  readonly number: { readonly count: number; readonly deltas: readonly number[] };
  /** Text edited, with the characters changed in each edit (edit distance). */
  readonly text: { readonly count: number; readonly charsChanged: readonly number[] };
  /** Lists changed, with the items added and removed across them. */
  readonly list: { readonly count: number; readonly added: number; readonly removed: number };
  /** A value the agent left out, supplied by the reviewer. */
  readonly filled: number;
  /** Any other change: an object, a boolean, or a value of another type. */
  readonly other: number;
}

/**
 * One field's review and correction, counted per reviewer kind so an automated reviewer's
 * labels never pass as a person's. `reviewed` counts approvals and corrections of runs that had
 * an agent offer; `corrected` those where the settled value differs from the agent's.
 */
export interface FieldStats {
  readonly field: string;
  readonly person: { readonly reviewed: number; readonly corrected: number };
  readonly automated: { readonly reviewed: number; readonly corrected: number };
  /** Settled values whose citations are all text the agent supplied, out of those settled. */
  readonly suppliedOnly: Rate;
  readonly changes: ChangeKinds;
  /**
   * The field's correction rate across its population's reviews in start order, in windows of
   * `CURVE_WINDOW` reviews: its convergence curve within one version. Persons' reviews only.
   */
  readonly curve: readonly Rate[];
}

/** Verdicts reviewers gave one check's flags. */
export interface FlagVerdicts {
  readonly checkId: string;
  readonly right: number;
  readonly wrong: number;
}

/**
 * What the population's judgment cost, from its judged events: one per call to the model or the
 * cache standing in for it. A call answered from a cache costs nothing, and a failed call costs
 * what it spent before failing.
 */
export interface JudgmentCost {
  /** Judged events: calls to the judgment source, answered or not. */
  readonly calls: number;
  /** Of those, the calls answered from a cache. */
  readonly cached: number;
  /** Of those, the calls that gave no answers. */
  readonly failed: number;
  /** Runs with at least one judged event. */
  readonly judgedRuns: number;
  readonly totalUsd: number;
  /** The total over every run in the population, judged or not: what a run costs here. */
  readonly perRunUsd: number;
}

export interface PopulationStats {
  readonly population: string;
  readonly contract: { readonly name: string; readonly version: number };
  readonly source: PopulationSource;
  readonly runs: number;
  readonly rung: Rung;
  /** Runs whose first agent offer had no blocker, of runs with an agent offer. */
  readonly firstOfferPassRate: Rate;
  /** Agent offers per settled run, over settled runs; undefined when none settled. */
  readonly offersPerSettlement: number | undefined;
  readonly outcomes: OutcomeMix;
  /**
   * With the contracts given, every check appears, a check that never fired with zero findings
   * at each field it covers; without them, only what fired.
   */
  readonly findings: readonly FindingCount[];
  /** Runs a person reviewed, of runs; automated reviews are counted on their own. */
  readonly reviewRate: { readonly person: Rate; readonly automated: Rate };
  readonly fields: readonly FieldStats[];
  readonly flagVerdicts: readonly FlagVerdicts[];
  readonly cases: { readonly person: number; readonly automated: number };
  /**
   * Corrections among spot-checked runs at auto, the evidence a promoted population is
   * drifting: spot checks a person corrected or rejected, of those a person judged. Not
   * applicable while the population has never been at auto, which is shown as such and never
   * as zero corrections: no spot check is not a clean spot check.
   */
  readonly spotChecks: Rate | "not_applicable";
  /** What the judgment cost; all zero for a contract without one. */
  readonly judgmentCost: JudgmentCost;
  /**
   * How often each judgment question's answer agreed with the answers reviewers gave, people's
   * and automated reviewers' apart. Empty without the contract, which says how to compare each
   * question's answers, or when it has no judgment.
   */
  readonly answerAgreement: readonly AnswerAgreement[];
  /**
   * Where the ledger suggests a person might change the contract, each with its runs. Only
   * suggestions: nothing acts on them.
   */
  readonly readings: Readings;
  /** The C2 call-out, for a client we don't control. */
  readonly callout: string | undefined;
  /** Anything that makes the numbers harder to compare, such as runs under two stillpoints. */
  readonly warnings: readonly string[];
}

/**
 * One field's correction rate across the versions of one contract filled by one source:
 * the convergence curve across versions, each version its own population, never pooled.
 */
export interface VersionCurve {
  readonly contract: string;
  /** The population key without its contract version. */
  readonly source: string;
  readonly field: string;
  readonly versions: readonly { readonly version: number; readonly corrected: Rate }[];
}

/**
 * One file of blind labels compared with the model: a contract version's, not a population's,
 * since a label answers a request whoever filled the work.
 */
export interface BlindLabelStats {
  readonly contract: { readonly name: string; readonly version: number };
  readonly agreement: AnswerAgreement;
}

export interface StatsReport {
  /** The instant stats were read, ISO 8601: what abandonment is worked out against. */
  readonly at: string;
  readonly populations: readonly PopulationStats[];
  readonly versionCurves: readonly VersionCurve[];
  /** Each file of blind labels given, compared with the model's answers. */
  readonly blindLabels: readonly BlindLabelStats[];
}

/** Reviews per point on a field's convergence curve. */
export const CURVE_WINDOW = 10;

/**
 * The C2 call-out: a client's label is set by whoever installed the server and can't be
 * verified, and its model, prompt and tools can change unseen.
 */
export const CLIENT_CALLOUT =
  "As labeled: this client's name, version and label are as it and its installer reported them. Its model, prompt and tools aren't ours and can change unseen, so a regression here can't be predicted.";
