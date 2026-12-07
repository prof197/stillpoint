import { type AnyContract, isContract } from "../contract/index.ts";
import { populationKey } from "../ledger/index.ts";
import {
  DEFAULT_BLOCKED_SUBMIT_LIMIT,
  type OfferInput,
  offerInputSchema,
  type RunApi,
  type StartedRun,
  startedRun,
} from "../loop/index.ts";
import { type AnyFulfiller, type Attempt, isFulfiller } from "./fulfiller.ts";
import { RunAttemptError, type RunOutcome } from "./run.ts";

export interface ResumeOptions {
  /** The loop the run goes through: in process, or a client of a server's tools. */
  readonly api: RunApi;
}

/**
 * Sends a refilled run back to the fulfiller that filled it: a person corrected a field an
 * upstream run gave it, so its input was filled again and its draft went stale, and the chain it
 * belongs to waits for a new offer. The fulfiller gets the run's input as it now stands, with
 * the upstream values under the same source ids, and is called attempt by attempt as `run`
 * calls it, until a submit settles the run or sends it to review.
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

  const attempts: Attempt[] = [];
  for (let number = 1; ; number++) {
    let open = true;
    try {
      const sent = await fulfiller.fulfill({
        run: started,
        input,
        config: fulfiller.config,
        attempt: number,
        previous: attempts.at(-1),
        lookup: (name: string, args: unknown) => {
          if (!open) return Promise.reject(new Error(`lookup "${name}" after its attempt ended`));
          return api.lookup(runId, name, args);
        },
      });
      open = false;
      const offerResult = await api.offer(runId, sent as OfferInput);
      const offer = offerInputSchema.parse(sent);
      const submit = await api.submit(runId, "complete");
      attempts.push({ number, offer, offerResult, submit });
      if (submit.result !== "blocked") return { runId, submit, attempts };
      if (submit.blockedSubmits >= submit.blockedSubmitLimit) {
        throw new Error(
          `the loop left the run blocked at ${submit.blockedSubmits} of ${submit.blockedSubmitLimit} blocked submits`,
        );
      }
    } catch (cause) {
      throw new RunAttemptError(runId, number, cause);
    } finally {
      open = false;
    }
  }
}
