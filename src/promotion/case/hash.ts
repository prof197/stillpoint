import { hashJson } from "../../contract/index.ts";
import type { PromotionCase } from "./types.ts";

/** A case as hashed and stored: everything but the instant it was read at. */
export type HashedCase = Omit<PromotionCase, "readAt">;

/**
 * The part of a case its hash covers. `promote` builds the case again when the person decides,
 * at a later instant than `promote show` printed it, so a hash over the instant would never
 * match; the evidence is what the person vouches for, and the decision records its own time.
 */
export function hashedPart(shown: PromotionCase): HashedCase {
  const { readAt: _readAt, ...evidence } = shown;
  return evidence;
}

/**
 * A case's hash: what a person names when they decide, so a decision is refused if the evidence
 * built at that moment isn't the evidence they read, and what the decision stores beside the
 * case. Two builds with no new events between them hash the same, whenever each was read.
 */
export function caseHash(shown: PromotionCase): string {
  return hashJson(hashedPart(shown));
}
