import type { AnyContract } from "../../contract/index.ts";
import type { AnswersLookup } from "../agreement.ts";
import type { BlindLabels } from "../labels.ts";
import type { Rate } from "../types.ts";

/**
 * Readings: where the ledger suggests a person might change a contract. Each names its
 * population, the counts that crossed its threshold and the runs behind them, so whoever reads
 * it can open those runs and judge. Nothing acts on a reading; it is plain data.
 */
export type Reading =
  | {
      /** A field people correct often that no check covers. */
      readonly kind: "uncovered_field";
      readonly population: string;
      readonly field: string;
      /** A person's settling reviews of the field that changed it, of those that reviewed it. */
      readonly corrected: Rate;
      readonly runIds: readonly string[];
    }
  | {
      /** People's corrections of a field citing no lookup result: facts the lookups lack. */
      readonly kind: "uncited_correction";
      readonly population: string;
      readonly field: string;
      /** Runs whose correction of the field cited no lookup result, of runs that corrected it. */
      readonly uncited: Rate;
      readonly runIds: readonly string[];
    }
  | {
      /** A flag reviewers mostly mark wrong. */
      readonly kind: "wrong_flag";
      readonly population: string;
      readonly checkId: string;
      /** A person's verdicts of wrong on the check's flags, of their verdicts on them. */
      readonly wrong: Rate;
      readonly runIds: readonly string[];
    }
  | {
      /** A blocker people often settle over. */
      readonly kind: "overridden_blocker";
      readonly population: string;
      readonly checkId: string;
      /** Runs a person settled over the check's blocker, of runs where a person faced it. */
      readonly overridden: Rate;
      readonly runIds: readonly string[];
    }
  | {
      /** Corrections rising among the spot checks of a population at auto. */
      readonly kind: "rising_spot_checks";
      readonly population: string;
      /** Spot checks a person corrected or rejected, in the window before the latest. */
      readonly previous: Rate;
      /** The same in the latest window; its corrected runs are the reading's runs. */
      readonly latest: Rate;
      readonly runIds: readonly string[];
    }
  | {
      /**
       * A judgment question whose answer people often overrule: worth rewording, so the model
       * reads it as people do, or dropping.
       */
      readonly kind: "overruled_question";
      readonly population: string;
      readonly question: string;
      /**
       * Whose answers overruled it: people's in reviews, or one person's blind labels. Each is
       * read on its own, never pooled.
       */
      readonly from: "reviews" | "blind_labels";
      /** For blind labels, who labeled. */
      readonly labeledBy?: string;
      /**
       * Answers differing from the model's beyond the question's tolerance, of the answers
       * compared with it: on a scale, an answer within the tolerance agrees.
       */
      readonly overruled: Rate;
      /** The question's tolerance in levels, when above 0: a scale's. */
      readonly tolerance?: number;
      /** The reviewed runs whose answers overruled it; none for blind labels. */
      readonly runIds: readonly string[];
      /** The request keys of the blind labels that overruled it; none for reviews. */
      readonly keys: readonly string[];
    }
  | {
      /**
       * A judgment question the model answered the same way in every run read: it tells no
       * work apart, so a flag resting on it never fires, or always does. Worth rewording so it
       * can, or dropping.
       */
      readonly kind: "unvarying_question";
      readonly population: string;
      readonly question: string;
      /** The one answer every run got. */
      readonly answer: boolean | string | number;
      /** Runs whose answer to it was read, each counted once; every one gave `answer`. */
      readonly runs: number;
      readonly runIds: readonly string[];
    };

export type ReadingKind = Reading["kind"];

/** A reading that couldn't be worked out for a population, and why: never a silent zero. */
export interface UnreadReading {
  readonly kind: ReadingKind;
  readonly reason: string;
}

export interface Readings {
  readonly found: readonly Reading[];
  readonly unread: readonly UnreadReading[];
}

export interface PopulationReadings extends Readings {
  readonly population: string;
}

export interface ReadingsReport {
  /** The instant the readings were taken, ISO 8601. */
  readonly at: string;
  readonly populations: readonly PopulationReadings[];
}

/** A count and a share of its denominator, both of which must be reached for a reading. */
export interface CountAndShare {
  readonly minCount: number;
  /** From 0 to 1, compared as at least. */
  readonly minShare: number;
}

export interface ReadingThresholds {
  readonly uncoveredField: CountAndShare;
  readonly uncitedCorrection: CountAndShare;
  readonly wrongFlag: CountAndShare;
  readonly overriddenBlocker: CountAndShare;
  readonly overruledQuestion: CountAndShare;
  readonly unvaryingQuestion: {
    /** Answered runs it takes, all giving one answer, before a question reads as unvarying. */
    readonly minRuns: number;
  };
  readonly risingSpotChecks: {
    /** Spot checks per window; the reading needs two full windows. */
    readonly window: number;
    /** How many more corrections the latest window must hold than the one before. */
    readonly minRise: number;
  };
}

/**
 * Every count-based reading needs at least three occurrences: one or two can be one odd input
 * or one reviewer's slip, while three of the same thing across runs is a pattern, and a few
 * dozen reviewed runs can reach it. The share keeps a large population's background rate from
 * firing on count alone, and is set per reading by what "often" means for it.
 */
export const DEFAULT_READING_THRESHOLDS: ReadingThresholds = {
  // One review in five changing a field nothing checks is a lot of unwatched error.
  uncoveredField: { minCount: 3, minShare: 0.2 },
  // Most of a field's corrections reaching outside the lookups: an occasional uncited fix is a
  // person's own knowledge, a majority is a source the contract doesn't serve.
  uncitedCorrection: { minCount: 3, minShare: 0.5 },
  // "Mostly" wrong: a clear majority, so 3 of 5 fires and a coin-flip 2 of 4 doesn't.
  wrongFlag: { minCount: 3, minShare: 0.6 },
  // A blocker is meant to hold; people settling over it in one run in four is often.
  overriddenBlocker: { minCount: 3, minShare: 0.25 },
  // A question's answer stands in for a person's; one answer in four that a person gives
  // differently makes the flags resting on it as likely noise as signal.
  overruledQuestion: { minCount: 3, minShare: 0.25 },
  // Work that differs gets the same answer by chance for a few runs; ten in a row is enough
  // that the question, not the work, is the likelier reason, and an eval set's ten inputs per
  // model can reach it.
  unvaryingQuestion: { minRuns: 10 },
  // Spot checks are sparse by design (one clean run in twenty at the loop's default), so the
  // windows are as small as they can be without one correction swinging a window's rate by
  // more than a fifth; two more corrections than the window before is a rise, one is noise.
  risingSpotChecks: { window: 5, minRise: 2 },
};

export interface ReadingsOptions {
  /** The instant the readings are taken, ISO 8601. */
  readonly at: string;
  /**
   * The contracts runs were filled under. Which fields no check covers comes from the contract
   * itself, so without the one a population ran under that reading is reported unread.
   */
  readonly contracts?: readonly AnyContract[];
  /** Only this population. */
  readonly population?: string;
  /** Overrides for some readings' thresholds; the rest keep their defaults. */
  readonly thresholds?: Partial<ReadingThresholds>;
  /**
   * The judgment's answers by request key, beyond those the ledger's judged events hold, such
   * as a committed cache: what blind labels, and reviews of runs judged under another version,
   * are compared with, and what a run whose own judgment recorded none is read by for the
   * unvarying-question reading.
   */
  readonly answers?: AnswersLookup;
  /**
   * People's blind answers on samples of recorded work. Each file is read for the populations
   * of the contract version it answers, as its own reading, never pooled with reviews.
   */
  readonly blindLabels?: readonly BlindLabels[];
}
