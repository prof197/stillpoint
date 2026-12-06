import { hashJson } from "../../contract/index.ts";
import type { PromotionCase } from "./types.ts";

/**
 * A case's hash: what a person names when they decide, so a decision is refused if the case
 * built at that moment isn't the one they read, and what the decision stores beside the case.
 */
export function caseHash(shown: PromotionCase): string {
  return hashJson(shown);
}
