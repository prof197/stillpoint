import { resolve } from "node:path";
import type { z } from "zod";
import { type AnyContract, isContract } from "../contract/index.ts";
import type { Ledger } from "../ledger/index.ts";
import {
  createLoop,
  type OfferInput,
  offerInputSchema,
  type RunApi,
  type StartedRun,
  type SubmitResult,
} from "../loop/index.ts";
import { type AnyFulfiller, type Attempt, type Fulfiller, isFulfiller } from "./fulfiller.ts";

export interface RunOptions {
  /**
   * The loop the run goes through: in process, or a client of a server's tools. Without one,
   * the run is recorded in the default ledger, `stillpoint.db` in the working directory.
   */
  readonly api?: RunApi;
  /** Recorded on the run and part of its population's key. */
  readonly label?: string;
  /**
   * The fulfiller takes over work people have reviewed, as plain code or a cheaper model in
   * place of an agent: the run starts only once its population's latest qualification
   * reproduced every case (see `qualify`). Given per call rather than declared on the fulfiller,
   * since swapping is where the code is deployed, not what it is: the same fulfiller fills runs
   * freely in a test or a development loop. Not part of its identity or population.
   */
  readonly swap?: boolean;
}

/** A run of a contract with dependencies, filled from upstream runs. */
export interface UpstreamRunOptions extends RunOptions {
  /**
   * The upstream runs to fill the input from, by dependency, as `startRun` takes them. The input
   * leaves out the keys they fill, and the fulfiller gets the input as the loop filled it.
   */
  readonly upstream: Readonly<Record<string, string | readonly string[]>>;
}

/** Where a wrapped run ended: settled, or waiting for a person. */
export interface RunOutcome {
  readonly runId: string;
  /** The last submit: `settled` or `review`, never `blocked`. */
  readonly submit: SubmitResult;
  readonly attempts: readonly Attempt[];
}

/**
 * A run the wrapper started but couldn't finish: the fulfiller threw, or a call to the loop
 * failed, as it does on an offer it refuses. The run is left open, as the loop has no way to
 * abandon one; submitting it as is would put a failure in front of a person as though it were
 * work. `runId` names it for `getRun`, and `cause` is the original error.
 */
export class RunAttemptError extends Error {
  readonly runId: string;
  readonly attempt: number;

  constructor(runId: string, attempt: number, cause: unknown) {
    const why = cause instanceof Error ? cause.message : String(cause);
    super(`Run ${runId} stopped on attempt ${attempt}, left open: ${why}`, { cause });
    this.name = "RunAttemptError";
    this.runId = runId;
    this.attempt = attempt;
  }
}

/**
 * Fills a contract with a fulfiller: starts a run recording the fulfiller's identity, then
 * offers what the fulfiller returns and submits it complete, attempt by attempt, feeding each
 * blocked submit's findings and reasons into the next: its blockers, and any flag, a check's
 * or the judgment's, that the agent may revise against. It ends when a submit settles the run or
 * sends it to review, the loop's blocked-submit limit included, which suspends the run for
 * exhaustion. A failure before the run exists, such as invalid input, is the loop's own error;
 * any failure after it is a RunAttemptError.
 */
export async function run<C extends AnyContract>(
  contract: C,
  input: z.input<C["input"]>,
  // biome-ignore lint/suspicious/noExplicitAny: whatever the fulfiller's config, it gets its own
  fulfiller: Fulfiller<z.output<C["input"]>, any>,
  options?: RunOptions,
): Promise<RunOutcome>;
/**
 * Fills a contract with dependencies from the upstream runs named: the input leaves out the keys
 * they fill. The contract's type doesn't say which keys those are, so the input is partial here
 * and the loop refuses one that sets a key it fills, or lacks another it needs.
 */
export async function run<C extends AnyContract>(
  contract: C,
  input: Partial<z.input<C["input"]>>,
  // biome-ignore lint/suspicious/noExplicitAny: whatever the fulfiller's config, it gets its own
  fulfiller: Fulfiller<z.output<C["input"]>, any>,
  options: UpstreamRunOptions,
): Promise<RunOutcome>;
export async function run(
  contract: AnyContract,
  input: unknown,
  fulfiller: AnyFulfiller,
  options: RunOptions & { readonly upstream?: UpstreamRunOptions["upstream"] } = {},
): Promise<RunOutcome> {
  if (!isContract(contract)) throw new Error("run needs a contract made by defineContract.");
  // A hand-built object would carry no checked name or version and no honest hash.
  if (!isFulfiller(fulfiller)) throw new Error("run needs a fulfiller made by defineFulfiller.");
  const api = options.api ?? (await defaultLoop(contract));

  const started = await api.startRun(contract.name, input, {
    fulfiller: options.swap === true ? { ...fulfiller.identity, swap: true } : fulfiller.identity,
    ...(options.label === undefined ? {} : { label: options.label }),
    ...(options.upstream === undefined ? {} : { upstream: options.upstream }),
  });
  // The loop filled the dependency keys from the upstream runs; the run's view holds the input
  // as filled, which is what the fulfiller works from.
  const filled = options.upstream === undefined ? input : (await api.getRun(started.runId)).input;
  // The loop accepted this input, so it parses; the fulfiller gets the parsed value.
  return attemptUntilDone(api, started, contract.input.parse(filled), fulfiller);
}

/** The ledger file a run given no api records to, in the working directory, as the CLI's is. */
export const DEFAULT_LEDGER = "stillpoint.db";

/** What the default ledger needs of the SQLite entry, which it loads only when a run needs it. */
interface SqliteEntry {
  readonly SqliteLedger: { open(path: string): Ledger & { close(): void } };
}

// The SQLite entry, by a name the import below doesn't spell out, so the main entry's static
// graph of imports, which test/layering.test.ts walks, leaves out the driver this loads only at
// a run given no api. The build rewrites the extension where the import runs.
const SQLITE_ENTRY = "../ledger/sqlite/index.ts";

interface DefaultLedger {
  readonly ledger: Ledger & { close(): void };
  // One loop per contract object, so two versions of one contract each get theirs: a loop
  // hosts one contract by name.
  readonly loops: Map<AnyContract, RunApi>;
}

let opened: Promise<DefaultLedger> | undefined;

/**
 * The loop over the default ledger for a contract, opening the ledger on first use. Nothing
 * happens on import: a program that passes its own api never touches the file, and never loads
 * better-sqlite3, an optional peer dependency.
 */
async function defaultLoop(contract: AnyContract): Promise<RunApi> {
  if (contract.judgment !== undefined) {
    throw new Error(
      `Contract "${contract.name}" has a judgment, and the default ledger has no source to answer it; pass { api }, a loop given a judgment source.`,
    );
  }
  opened ??= openDefault();
  const pending = opened;
  let current: DefaultLedger;
  try {
    current = await pending;
  } catch (error) {
    // A failed open isn't kept, so a run after the cause is fixed tries again.
    if (opened === pending) opened = undefined;
    throw error;
  }
  let loop = current.loops.get(contract);
  if (loop === undefined) {
    loop = createLoop({ ledger: current.ledger, contracts: [contract] });
    current.loops.set(contract, loop);
  }
  return loop;
}

async function openDefault(): Promise<DefaultLedger> {
  // Resolved now, not on import, so a program that changes directory first records there.
  const path = resolve(process.cwd(), DEFAULT_LEDGER);
  let sqlite: SqliteEntry;
  try {
    sqlite = (await import(SQLITE_ENTRY)) as SqliteEntry;
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new Error(
      `run records to ${path} with better-sqlite3, which isn't installed: npm install better-sqlite3, or pass { api }, a loop over a ledger of your own.`,
      { cause: error },
    );
  }
  return { ledger: sqlite.SqliteLedger.open(path), loops: new Map() };
}

/**
 * Closes the default ledger, if a run opened it. The next run given no api opens it again, in
 * the working directory as it is then.
 */
export async function closeDefaultLedger(): Promise<void> {
  const pending = opened;
  opened = undefined;
  if (pending === undefined) return;
  const current = await pending.catch(() => undefined);
  current?.ledger.close();
}

/**
 * Calls the fulfiller attempt by attempt on a run already started, offering and submitting what
 * it returns, until a submit settles the run or sends it to review. `run` and `resume` share it,
 * so a refilled run goes back to its fulfiller exactly as its first fulfillment went.
 */
export async function attemptUntilDone(
  api: RunApi,
  started: StartedRun,
  input: unknown,
  fulfiller: AnyFulfiller,
): Promise<RunOutcome> {
  const runId = started.runId;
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
        lookup: (name, args) => {
          // A call left running after its attempt would record a source under the next offer.
          if (!open) return Promise.reject(new Error(`lookup "${name}" after its attempt ended`));
          return api.lookup(runId, name, args);
        },
      });
      open = false;
      // The loop parses it, and records a refusal with its error, as it does for an offer that
      // comes through the tools; once it's accepted it parses here too.
      const offerResult = await api.offer(runId, sent as OfferInput);
      const offer = offerInputSchema.parse(sent);
      const submit = await api.submit(runId, "complete");
      attempts.push({ number, offer, offerResult, submit });
      if (submit.result !== "blocked") return { runId, submit, attempts };
      // The loop suspends a run at its limit; a blocked submit at the limit means it didn't, and
      // retrying would never end.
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
