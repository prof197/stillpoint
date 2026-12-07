import type { JudgmentSource } from "stillpoint";
import type { Budget } from "./budget.ts";

/**
 * A judgment source for loops that make no submit, such as the scratch runs that make an
 * input's lookups: a loop over a judged contract needs a source, and this one is never asked.
 */
export const NO_SUBMIT_JUDGMENT: JudgmentSource = async () => ({
  ok: false,
  error: "This loop makes no submit, so it asks no judgment",
  costUsd: 0,
});

/**
 * Builds the source that answers a live run's judged contracts. It's given the agents' budget so
 * its calls are held to the same cap and logged with theirs.
 */
export type LiveJudgment = (budget: Budget) => JudgmentSource;
