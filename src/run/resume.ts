import { type AnyContract, isContract } from "../contract/index.ts";
import { populationKey } from "../ledger/index.ts";
import {
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  type RunApi,
  type StartedRun,
  startedRun,
} from "../loop/index.ts";
import { type AnyFulfiller, isFulfiller } from "./fulfiller.ts";
import { attemptUntilDone, type RunOutcome } from "./run.ts";

export interface ResumeOptions {
  /** The loop the run goes through: in process, or a client of a server's tools. */
  readonly api: RunApi;
}

/**
 * Sends a refilled run back to the fulfiller that filled it: a person corrected a field an
 * upstream run gave it, so its input was filled again and its draft went stale, and the chain it
 * belongs to waits for a new offer. The fulfiller gets the run's input as it now stands, with
 * the upstream values under the same source ids, and is called attempt by attempt as `run`
 * calls it, by the same loop, until a submit settles the run or sends it to review.
 *
 * Only the fulfiller the run started under may resume it, so the new offer stays in the
 * population the run counts in. A run that isn't open with a refill to answer is refused: an
 * open run that was never refilled is its first fulfillment's, and `run` owns those.
 */
export async function resume(
  contract: AnyContract,
  runId: string,
  fulfiller: AnyFulfiller,
  options: ResumeOptions,
): Promise<RunOutcome> {
  if (!isContract(contract)) throw new Error("resume needs a contract made by defineContract.");
  if (!isFulfiller(fulfiller)) throw new Error("resume needs a fulfiller made by defineFulfiller.");
  const { api } = options;
  const view = await api.getRun(runId);
  if (view.contract.name !== contract.name || view.contract.version !== contract.version) {
    throw new Error(
      `Run ${runId} fills ${view.contract.name} version ${view.contract.version}, not ${contract.name} version ${contract.version}`,
    );
  }
  const own = populationKey({ contract: view.contract, fulfiller: fulfiller.identity });
  if (view.population !== own && !view.population.startsWith(`${own} `)) {
    throw new Error(
      `Run ${runId} is in population ${view.population}; only the fulfiller it started under, not ${fulfiller.name} version ${fulfiller.version}, may resume it`,
    );
  }
  if (view.status !== "open" || !view.reasons.some((reason) => reason.kind === "refilled")) {
    throw new Error(
      `Run ${runId} is ${view.status} with no refill to answer; only a refilled run goes back to its fulfiller`,
    );
  }
  const input = contract.input.parse(view.input);
  const started: StartedRun = {
    ...startedRun(contract, runId, view.blockedSubmitLimit ?? DEFAULT_BLOCKED_SUBMIT_LIMIT),
    ...(view.upstream === undefined ? {} : { upstream: view.upstream }),
  };

  return attemptUntilDone(api, started, input, fulfiller);
}
