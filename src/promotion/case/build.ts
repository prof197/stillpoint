import type { BuildCase, PromotionCase } from "./types.ts";

/** Builds a population's promotion case from the ledger at one instant. */
export const buildCase: BuildCase = () =>
  Promise.reject(new Error("The promotion case isn't built yet"));

/** The case as lines for the terminal, in the order it's read. */
export function formatCase(_shown: PromotionCase): string[] {
  throw new Error("The promotion case isn't built yet");
}
