import type { RecordedFinding } from "./checks.ts";
import type { AnyContract } from "./contract.ts";
import type { Citations, RunContext } from "./sources.ts";

/** Values for some or all fields, each citing sources. Values are parsed, so they're unknown. */
export interface Offer {
  readonly values: Readonly<Record<string, unknown>>;
  readonly citations: Citations;
}

/**
 * `invalid` when any blocker fired; otherwise `incomplete` when a field is missing; otherwise
 * `valid`, flags included. Info findings never change the outcome.
 */
export type Outcome = "valid" | "invalid" | "incomplete";

export interface Validation {
  readonly outcome: Outcome;
  /** In stage order: schema, built-ins, then contract checks as written. */
  readonly findings: readonly RecordedFinding[];
  /** Fields the offer leaves out. Contract checks run only when this is empty. */
  readonly missing: readonly string[];
  /**
   * Fields no check covers and no judgment question reads; coverage isn't completeness, but
   * these have none at all.
   */
  readonly unchecked: readonly string[];
  /** Fields a judgment question reads, judged apart from whether code checks them too. */
  readonly judged: readonly string[];
}

/**
 * Runs the fixed stages over one offer: schema, built-in checks, contract checks in order with
 * gates, then the judgment over its recorded answers. Pure: the same contract, offer and run
 * give the same validation.
 */
export type Validate = (contract: AnyContract, offer: Offer, run: RunContext) => Validation;
