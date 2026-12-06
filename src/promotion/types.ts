import type { Decision } from "../ledger/index.ts";

export type DecisionAction = Decision["action"];

/** What a person decides about a population, on the case they read. */
export interface DecisionInput {
  readonly population: string;
  readonly action: DecisionAction;
  /** The person deciding, by name. */
  readonly by: string;
  readonly reason: string;
  /** The hash of the case the person read; the decision is refused if it isn't the case now. */
  readonly caseHash: string;
}

export type PromotionErrorCode =
  /** The case built now isn't the one the person read: the evidence changed since. */
  | "stale_case"
  /** The action doesn't fit the rung the population is at, such as promoting one at auto. */
  | "invalid_decision";

/** A decision stillpoint won't record, with what to do about it. */
export class PromotionError extends Error {
  readonly code: PromotionErrorCode;

  constructor(code: PromotionErrorCode, message: string) {
    super(message);
    this.name = "PromotionError";
    this.code = code;
  }
}
