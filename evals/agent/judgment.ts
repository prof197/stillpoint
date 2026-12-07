import type { JudgmentSource, LiveJudgmentOptions } from "stillpoint";
import { budgetedJudgment } from "../judgment/backfill.ts";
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

/**
 * Asks each request's pinned model live, holding every call's worst case to the agents' budget
 * and logging what it cost in their spend log. The loop asks by request, not by run, so a spend
 * line names the request by its key's first 16 hex digits (`judgment-<key>`); the run's ledger
 * records the same key on its judged event, which ties the two together.
 */
export function budgetedSource(
  budget: Budget,
  options: Omit<LiveJudgmentOptions, "hold" | "spent"> = {},
): JudgmentSource {
  const judgment = budgetedJudgment(budget, options);
  return (request) => judgment.callFor(request.key.slice(0, 16))(request);
}
