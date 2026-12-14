import type { z } from "zod";
import type { AnyContract } from "../../contract/index.ts";
import type { ReadonlyLedger, Reviewer, Rung } from "../../ledger/index.ts";
import type { AnswerAgreement, BlindLabels, PopulationSource, Rate } from "../../stats/index.ts";

type Json = z.core.util.JSONType;

/**
 * The promotion case: the evidence a person reads before moving a population between rungs,
 * built from the ledger alone at one instant. Its fields are in the order it's read: the one
 * number agreement comes to, the line saying what that number rests on, the runs replay moved,
 * the fields auto would settle unread, and the detail under them. A decision stores the case
 * whole beside its hash, so the evidence behind every rung change can be read back as shown.
 */
export interface PromotionCase {
  readonly population: string;
  readonly contract: { readonly name: string; readonly version: number };
  readonly source: PopulationSource;
  readonly rung: Rung;
  /** The instant the case was read at, ISO 8601. */
  readonly readAt: string;
  /**
   * The lead: clean runs agreed, with the lower bound, one row per kind of reviewer. People's
   * row comes first; an automated reviewer's row is its own, never pooled with people's.
   */
  readonly agreement: readonly AgreementRow[];
  /** How many of those runs are live and how many replayed, and why replayed runs count. */
  readonly carryover: Carryover;
  /**
   * The latest replay of the generated evals through this population's fulfiller, as of the
   * instant: how many accepted values it reproduced, and whether that lets it fill the contract.
   * Absent when none was run, so a population that never needed one reads as it always did.
   */
  readonly qualification?: CaseQualification;
  /**
   * The latest replay of captured cases through this population's fulfiller under its version,
   * as of the instant, scored by the automated reviewer `replay`: a row of its own, never pooled
   * with people's. Absent when none was recorded, so a population never replayed reads as it
   * always did.
   */
  readonly replay?: CaseReplay;
  /** Runs replay judged differently under this version than under the one they ran under. */
  readonly moved: readonly MovedRun[];
  /**
   * Reviewed runs left out of agreement because a field they read from an upstream run didn't
   * settle as it was given to them: their agent worked from values that never stood, so neither
   * a person's approval nor their correction says how well it fills this contract. Absent for a
   * contract without dependencies, whose case reads as it always did.
   */
  readonly upstreamOut?: readonly UpstreamOut[];
  /** What auto would settle without anyone reading it. */
  readonly unread: Unread;
  readonly coverage: CaseCoverage;
  /**
   * The contract's judgment and how often its answers agreed with people's, question by
   * question. Absent for a contract without a judgment, whose case reads as it always did.
   */
  readonly judgment?: CaseJudgment;
  /** How many clean runs, all agreed, it takes to show each level of agreement. */
  readonly ruleOfThree: readonly RuleOfThreeRow[];
  readonly recency: Recency;
  /**
   * Evidence shown beside this population's and never pooled with it: the previous major
   * version of a client we don't control, or the previous contract version when the agent's
   * view changed.
   */
  readonly beside: readonly Beside[];
  /** Every correction, each linked to its run. */
  readonly corrections: readonly Correction[];
  /** Every reject, which counts as a failure. */
  readonly rejects: readonly Reject[];
  /** Each field's correction rate over time, by reviewer kind. */
  readonly rates: readonly FieldRate[];
  /** The decisions already made on this population, oldest first. */
  readonly decisions: readonly PastDecision[];
}

/** A fulfiller's replay of the generated evals, as the case shows it. */
export interface CaseQualification {
  readonly at: string;
  /** Who ran it: a person's name, or an automated actor's. */
  readonly by: string;
  readonly cases: number;
  readonly reproduced: number;
  /** Every case replayed reproduced, so the fulfiller may fill the contract. */
  readonly qualifies: boolean;
  readonly misses: readonly {
    readonly runId: string;
    readonly reviewSeq: number;
    readonly fields: readonly string[];
    readonly error?: string;
  }[];
}

/**
 * A pass of replay over captured cases, as the case shows it: what was replayed and from where,
 * and how the replays agreed with the cases' accepted values. A clean replay is one whose last
 * submit drew no blocker, no flag and no gap, as a clean run's does, and it agrees when every
 * field matched its accepted value, or, for a field the case had no value for, a person judged
 * it right. The lower bound follows the rule the agreement rows use.
 */
export interface CaseReplay {
  /** The replay population the row reads: this population's key with ` replay` at the end. */
  readonly population: string;
  /** The reviewer whose scores the row counts: automated, never a person. */
  readonly reviewer: { readonly kind: "automated"; readonly name: string };
  /** When the pass ran, and who ran it. */
  readonly at: string;
  readonly by: string;
  /** The cases replayed: the pass's runs. */
  readonly replayed: number;
  /** The cases the pass couldn't replay, each with why; never counted. */
  readonly notReplayable: readonly {
    readonly runId: string;
    readonly reviewSeq: number;
    readonly version: number;
    readonly reason: string;
  }[];
  /** The contract versions the cases ran under, oldest first. */
  readonly versions: readonly number[];
  /** When the cases were captured: their runs' first and last starts. */
  readonly captured: { readonly first: string; readonly last: string } | undefined;
  /** Replays whose last submit was clean. */
  readonly clean: number;
  /** Of them, those with a new field no person has judged yet: not counted until one does. */
  readonly waiting: number;
  /** Clean replays every field of which matched, or was judged right by a person. */
  readonly agreed: number;
  /** The one-sided lower bound on agreement over the clean replays scored; undefined for none. */
  readonly lowerBound: number | undefined;
  /** Clean replays that didn't agree, with the fields that differed or were judged wrong. */
  readonly disagreed: readonly {
    readonly runId: string;
    readonly of: { readonly runId: string; readonly reviewSeq: number };
    readonly fields: readonly string[];
    /**
     * Of those fields, the new ones a person judged wrong, and who: the rest differed from the
     * case's accepted value. Absent when a person judged none wrong.
     */
    readonly judgedWrong?: { readonly by: string; readonly fields: readonly string[] };
  }[];
}

/** A downstream run left out of agreement, with each upstream run that kept it out. */
export interface UpstreamOut extends CaseRun {
  readonly evidence: Evidence;
  readonly upstream: readonly UpstreamMiss[];
}

/**
 * Why an upstream run keeps a downstream run out: the fields it gave were changed before they
 * settled, by a person's correction or by its agent's offer after a refill; it was rejected; or,
 * at the instant the case is read, it hasn't settled yet.
 */
export interface UpstreamMiss {
  readonly runId: string;
  readonly dependency: string;
  readonly why: "changed" | "rejected" | "unsettled";
  /** For `changed`, the fields read that settled other than they were given. */
  readonly fields: readonly string[];
}

/** A run the case points at. */
export interface CaseRun {
  readonly runId: string;
  readonly startedAt: string;
}

/**
 * Where a run's evidence comes from: a run of this version, or a run of an earlier version that
 * replay judged again under this one, which counts only when the agent's view didn't change.
 */
export type Evidence = "live" | "replayed";

/**
 * Agreement among one kind of reviewer. A clean run is a reviewed run whose submit had no
 * blocker, no flag and no gap, and wasn't sent as is: a run auto would have settled. Only those
 * count, because auto changes nothing else. A judgment's flags and a judgment that failed hold a
 * run back as a check's flag does, and a run that revised against a flag never counts as clean,
 * since it goes to a person at any rung; info findings alone leave a run clean, since info never
 * routes. A replayed run is clean when it's clean under this version.
 */
export interface AgreementRow {
  readonly reviewer: Reviewer["kind"];
  readonly clean: number;
  /** Clean runs approved with nothing changed. */
  readonly agreed: number;
  /**
   * The one-sided 95% lower bound on the agreement rate, from the Beta distribution
   * (Clopper-Pearson); undefined when no run is clean.
   */
  readonly lowerBound: number | undefined;
  /** Of the clean runs, those run under this version and those carried through replay. */
  readonly live: number;
  readonly replayed: number;
  /** Who approved the agreed runs, and how many each, so a rubber stamp shows. */
  readonly approvers: readonly { readonly name: string; readonly runs: number }[];
  /** Clean runs the reviewers corrected or rejected. */
  readonly disagreed: readonly Disagreement[];
  /**
   * Fields some of these clean runs' reviews didn't judge: those the reviewer named, and those
   * whose label was withdrawn. None for people unless a label of theirs was withdrawn.
   */
  readonly unjudged: readonly string[];
}

export interface Disagreement extends CaseRun {
  readonly action: "correct" | "reject";
  /** The fields corrected; none for a reject. */
  readonly fields: readonly string[];
  readonly evidence: Evidence;
}

/** Whether earlier versions' runs count here, and the line that says so. */
export interface Carryover {
  /** The earlier versions of this population whose runs replay judged again, oldest first. */
  readonly from: readonly { readonly version: number; readonly population: string }[];
  /**
   * Whether the agent saw the same contract in those versions as in this one; unknown when a
   * run recorded no view and the version it ran under isn't kept to work it out.
   */
  readonly agentView: "same" | "changed" | "unknown" | "no_earlier_version";
  /** Replayed runs count as evidence only when the agent's view is the same. */
  readonly counts: boolean;
  /** Earlier runs judged again under this version. */
  readonly replayed: number;
  /**
   * For a contract with a judgment: earlier runs that couldn't be judged again, because no
   * answers were recorded for the request this version's judgment puts about them, in the
   * ledger or in the answers given. They aren't counted, and the line says so.
   */
  readonly unanswered?: number;
  /** The line under the lead: live and replayed runs, and why replayed runs count or don't. */
  readonly line: string;
}

/** A run whose route replay changed: clean where it drew findings, or the other way round. */
export interface MovedRun extends CaseRun {
  readonly version: number;
  readonly was: "clean" | "findings";
  readonly now: "clean" | "findings";
  /** The blockers and flags this version finds. */
  readonly findings: readonly {
    readonly checkId: string;
    readonly severity: "blocker" | "flag";
    readonly path: readonly string[];
  }[];
  /** The fields this version finds missing, which hold a submit back as findings do. */
  readonly missing: readonly string[];
}

/** The fields auto would settle unread: by no check, or by no reviewer whose agreement counts. */
export interface Unread {
  /** Fields no check covers. */
  readonly unchecked: readonly string[];
  /** For each reviewer kind, the fields its reviews didn't judge. */
  readonly unjudged: readonly {
    readonly reviewer: Reviewer["kind"];
    readonly fields: readonly string[];
  }[];
  /**
   * Each field a judgment question reads, with those of its questions no person has answered
   * yet, in a review or a blind label. Code checks on the field don't vouch for what the
   * question decides, so at auto the model's answer to it would settle the field unread.
   * Absent when every question has a person's answers, or for a contract without a judgment,
   * so those cases hash as they did.
   */
  readonly unmeasured?: readonly {
    readonly field: string;
    readonly questions: readonly string[];
  }[];
}

export interface CaseCoverage {
  /** Each field some check covers, with those checks. */
  readonly checked: readonly {
    readonly field: string;
    readonly checks: readonly {
      readonly id: string;
      readonly severity: "blocker" | "flag" | "info";
    }[];
  }[];
  /** Fields neither a check covers nor a judgment question reads. */
  readonly unchecked: readonly string[];
  /**
   * Each field a judgment question reads, with those questions, listed apart from the code
   * checks: a model's answer isn't a check's proof. Absent for a contract without a judgment.
   */
  readonly judged?: readonly {
    readonly field: string;
    readonly questions: readonly string[];
  }[];
}

/** The judgment a contract declares, and how its answers fared against people's. */
export interface CaseJudgment {
  readonly model: { readonly provider: string; readonly id: string };
  readonly questions: readonly {
    readonly id: string;
    readonly ask: string;
    /** The answers it takes, as a person reads them: `yes / no`, `formal / warm / casual`. */
    readonly answers: string;
    readonly covers: readonly string[];
  }[];
  /**
   * Agreement with the model per question: answers in people's reviews, in automated reviews
   * when any gave some, and each file of blind labels for this version, each a row of its own.
   */
  readonly agreement: readonly AnswerAgreement[];
  /**
   * Questions people's answers overrule at least as often as the overruled-question reading's
   * default threshold, from reviews or from one file of blind labels, never the two pooled. On
   * a scale, only an answer beyond the question's tolerance overrules.
   */
  readonly overruled: readonly {
    readonly question: string;
    readonly from: "reviews" | "blind_labels";
    readonly labeledBy?: string;
    readonly overruled: Rate;
    /** The question's tolerance in levels, when above 0: a scale's. */
    readonly tolerance?: number;
  }[];
  /**
   * Questions the model gave one answer in every run of the evidence it answered, across at
   * least the unvarying-question reading's default number of runs, so the case and stats agree:
   * a question that tells no work apart vets nothing auto would settle.
   */
  readonly unvarying: readonly {
    readonly question: string;
    readonly answer: boolean | string | number;
    /** The answered runs, every one giving `answer`. */
    readonly runs: number;
  }[];
}

export interface RuleOfThreeRow {
  /** An agreement level, such as 0.95. */
  readonly agreement: number;
  /** The clean runs, every one agreed, whose lower bound reaches it. */
  readonly cleanRuns: number;
}

/** When the evidence was gathered and, for a client we don't control, what that means. */
export interface Recency {
  readonly firstRun: string | undefined;
  readonly lastRun: string | undefined;
  readonly lastReview: string | undefined;
  /** The call-out for a client we don't control. */
  readonly callout: string | undefined;
  /** Each full client version the runs came from, oldest first, so a minor change shows. */
  readonly clientVersions: readonly {
    readonly version: string;
    readonly runs: number;
    readonly firstRun: string;
  }[];
}

export interface Beside {
  readonly population: string;
  readonly why: "previous_major" | "previous_version";
  readonly agreement: readonly AgreementRow[];
  /** For a previous contract version, how many of its runs replay moved under this one. */
  readonly moved: number | undefined;
}

export interface Correction extends CaseRun {
  readonly reviewer: Reviewer;
  readonly reviewedAt: string;
  readonly field: string;
  readonly before?: Json;
  readonly after: Json;
  readonly note?: string;
  readonly evidence: Evidence;
  /**
   * Why the label this correction was made against was later withdrawn, when it was. A
   * withdrawn correction is shown, never counted.
   */
  readonly withdrawn?: string;
}

export interface Reject extends CaseRun {
  readonly reviewer: Reviewer;
  readonly reviewedAt: string;
  readonly reason: string;
  readonly evidence: Evidence;
}

/** One field's correction rate over the population's reviews in start order, in windows. */
export interface FieldRate {
  readonly field: string;
  readonly reviewer: Reviewer["kind"];
  readonly windows: readonly { readonly corrected: number; readonly reviewed: number }[];
}

export interface PastDecision {
  readonly at: string;
  readonly by: string;
  readonly action: "promote" | "keep" | "demote";
  readonly from: Rung;
  readonly to: Rung;
  readonly reason: string;
  readonly caseHash: string;
}

/** What a case is built from, beside the ledger. */
export interface CaseOptions {
  /**
   * The contracts, every kept version of each: the population's own version for coverage, and
   * earlier ones so their runs can be judged again and their agent's view worked out.
   */
  readonly contracts: readonly AnyContract[];
  /** The instant to read the ledger at, ISO 8601. */
  readonly at: string;
  /**
   * Labels found wrong after their review, by run: a correction or approval of a withdrawn field
   * is shown as withdrawn and that field counts as unjudged on that run. Only a caller that kept
   * the labels apart from the ledger, such as the agent evals, knows them.
   */
  readonly withdrawn?: (runId: string) => Withdrawn | undefined;
  /** Fields a review didn't judge, for reviews recorded before reviews could name them. */
  readonly unjudged?: (runId: string) => readonly string[] | undefined;
  /**
   * The judgment's answers by request key, beyond those the ledger's own judged events hold:
   * the committed cache of answers for runs recorded before their contract had a judgment.
   * A replayed run whose judgment finds no answers isn't counted.
   */
  readonly answers?: (key: string) => Readonly<Record<string, unknown>> | undefined;
  /**
   * People's blind answers on samples of recorded work; the files for the case's contract
   * version are shown as their own agreement rows, never pooled with reviews.
   */
  readonly blindLabels?: readonly BlindLabels[];
}

export interface Withdrawn {
  readonly fields: readonly string[];
  readonly reason: string;
}

export type BuildCase = (
  ledger: ReadonlyLedger,
  population: string,
  options: CaseOptions,
) => Promise<PromotionCase>;
