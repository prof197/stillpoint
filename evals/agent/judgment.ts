import type { JudgmentSource } from "stillpoint";

/**
 * A judgment source for loops that make no submit, such as the scratch runs that make an
 * input's lookups: a loop over a judged contract needs a source, and this one is never asked.
 */
export const NO_SUBMIT_JUDGMENT: JudgmentSource = async () => ({
  ok: false,
  error: "This loop makes no submit, so it asks no judgment",
  costUsd: 0,
});
