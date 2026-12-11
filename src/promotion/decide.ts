import { z } from "zod";
import {
  type Decision,
  type Ledger,
  LedgerRefusal,
  parseReplayPopulation,
  type Rung,
  type StoredDecision,
} from "../ledger/index.ts";
import { caseHash, hashedPart } from "./case/hash.ts";
import type { PromotionCase } from "./case/types.ts";
import { type DecisionAction, type DecisionInput, PromotionError } from "./types.ts";

/** A decision as a person gives it, before it's checked against the case and the ledger. */
export const decisionInputSchema = z.strictObject({
  population: z.string().min(1, "name the population"),
  action: z.enum(["promote", "keep", "demote"]),
  by: z.string().min(1, "name the person deciding"),
  reason: z.string().min(1, "give a reason"),
  caseHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/, "name the case by its hash: 64 lowercase hex characters"),
});

/** The rung each action needs a population to be at, and where it leaves it. */
const MOVES: Record<DecisionAction, { readonly from: readonly Rung[]; readonly to?: Rung }> = {
  promote: { from: ["assist"], to: "auto" },
  demote: { from: ["auto"], to: "assist" },
  keep: { from: ["assist", "auto"] },
};

/**
 * Records a person's decision on a population's rung, with their reason and the case they read,
 * stored whole beside its hash. `shown` is the case built at this moment; the decision is refused
 * unless its hash is the one the person names, so nobody decides on evidence that has changed.
 */
export async function decide(
  ledger: Ledger,
  shown: PromotionCase,
  input: DecisionInput,
  at: string,
): Promise<StoredDecision> {
  const parsed = decisionInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new PromotionError("invalid_decision", z.prettifyError(parsed.error));
  }
  const { population, action, by, reason } = parsed.data;
  const replayed = parseReplayPopulation(population);
  if (replayed !== undefined) {
    throw new PromotionError(
      "invalid_decision",
      `"${population}" holds replays, which fill no live work and so have no rung; decide on "${replayed.live}", whose case shows them`,
    );
  }

  if (shown.population !== population) {
    throw new PromotionError(
      "stale_case",
      `The case is for "${shown.population}", not "${population}"`,
    );
  }
  const hash = caseHash(shown);
  if (hash !== parsed.data.caseHash) {
    throw new PromotionError(
      "stale_case",
      `The case for "${population}" is ${hash.slice(0, 12)} now, not the ${parsed.data.caseHash.slice(0, 12)} you read`,
    );
  }
  // The hash proves only that the person read this case. A caller that kept a case built before
  // another decision can still pass it, so the ledger, not the case, says where the population is.
  const from = await ledger.rungOf(population);
  if (shown.rung !== from) {
    throw new PromotionError(
      "stale_case",
      `The case shows "${population}" at ${shown.rung}, but a decision has moved it to ${from} since`,
    );
  }
  const move = MOVES[action];
  if (!move.from.includes(from)) {
    throw new PromotionError(
      "invalid_decision",
      `"${population}" is at ${from}: ${action} moves a population from ${move.from.join(" or ")}`,
    );
  }

  const decision: Decision = {
    type: "decided",
    population,
    at,
    by: { kind: "person", name: by },
    action,
    from,
    to: move.to ?? from,
    reason,
    // The case is typed data that can hold undefined members, such as a lower bound with no
    // clean runs; the ledger keeps JSON. hashJson drops undefined members too, so the hash the
    // person named is still the hash of what's stored. The instant the case was read at is left
    // out with the hash: the decision's own time says when.
    case: { hash, content: JSON.parse(JSON.stringify(hashedPart(shown))) },
  };
  try {
    return await ledger.decide(decision);
  } catch (error) {
    // Another decision landed between reading the rung and recording this one.
    if (error instanceof LedgerRefusal && error.code === "stale_decision") {
      throw new PromotionError(
        "stale_case",
        `Another decision on "${population}" was recorded first: ${error.message}`,
      );
    }
    throw error;
  }
}
