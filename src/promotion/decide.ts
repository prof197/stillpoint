import type { Ledger, StoredDecision } from "../ledger/index.ts";
import type { PromotionCase } from "./case/types.ts";
import type { DecisionInput } from "./types.ts";

/**
 * Records a person's decision on a population's rung, with their reason and the case they read,
 * stored whole beside its hash. `shown` is the case built at this moment; the decision is refused
 * unless its hash is the one the person names, so nobody decides on evidence that has changed.
 */
export function decide(
  _ledger: Ledger,
  _shown: PromotionCase,
  _input: DecisionInput,
  _at: string,
): Promise<StoredDecision> {
  return Promise.reject(new Error("Promotion decisions aren't built yet"));
}
