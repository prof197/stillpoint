import { type Ledger, type LedgerEventOf, LedgerRefusal } from "../ledger/index.ts";
import { actsOf, approvalOf } from "./record.ts";
import {
  ActRefusal,
  type ActResult,
  type ActRunner,
  type ActRunnerOptions,
  type AnyAct,
  payloadHash,
} from "./types.ts";

/**
 * The runner that performs acts: the only caller of an act's `perform`. An act runs once per
 * approval, only on the payload a person approved, and never before every run it draws on has
 * settled.
 */
export function createActRunner(options: ActRunnerOptions): ActRunner {
  return buildActRunner(options, {});
}

/** The two guards the box names: the payload's hash, and its inputs' settlement. */
export type ActGuard = "payload" | "settlement";

/**
 * The runner with one guard left out. It exists so a test can show each guard is what stops an
 * act, rather than some other check refusing it by accident; it isn't exported from the package,
 * so no user can build a runner that lacks one.
 */
export function buildActRunner(
  options: ActRunnerOptions,
  seam: { readonly without?: ActGuard },
): ActRunner {
  const { ledger, now } = options;
  const guards = (guard: ActGuard) => seam.without !== guard;

  return {
    async approve(act, request) {
      const { runId, by } = request;
      if ((await ledger.events(runId)).length === 0) {
        throw new LedgerRefusal("unknown_run", `Run "${runId}" hasn't started`);
      }
      const hash = hashOf(act, request.payload);
      // The run the act carries out is always among its inputs: its work is what the act sends.
      const inputs = [...new Set([runId, ...request.inputs])];
      // A person approves a payload built from settled values. Approved any earlier, a review
      // could still correct those values, and the payload's hash would match all the same.
      if (guards("settlement")) await refuseUnsettled(ledger, inputs, "approved");
      const stored = await ledger.append({
        type: "act_approved",
        runId,
        at: now(),
        by: { kind: "person", name: by },
        act: act.name,
        payloadHash: hash,
        inputs,
      });
      if (stored.type !== "act_approved") throw new Error("The ledger stored another event");
      return approvalOf(stored);
    },

    async perform(act, request) {
      const { runId, approvalSeq } = request;
      // Hashed and copied before the first await, so a caller changing its payload object while
      // the ledger is read can't change what runs from what was checked.
      const hash = hashOf(act, request.payload);
      const payload: unknown = structuredClone(act.payload.parse(request.payload));
      return exclusive(ledger, `${runId}\n${approvalSeq}`, async () => {
        const approved = actsOf(await ledger.events(runId)).find(
          (entry) => entry.approval.seq === approvalSeq,
        );
        if (approved === undefined || approved.approval.act !== act.name) {
          throw new ActRefusal(
            "unapproved",
            `Run "${runId}" has no approval of ${act.name} at seq ${approvalSeq}`,
          );
        }
        const { approval } = approved;
        // Any attempt uses the approval, a failed one too: an act can fail part way, after some
        // of it reached the outside system, and trying again unseen could repeat that part. A
        // person reads the error and approves again, perhaps a payload trimmed to what's left.
        if (approved.performed.length > 0) {
          throw new ActRefusal(
            "approval_used",
            `The approval at seq ${approvalSeq} on run "${runId}" was used at seq ${approved.performed[0]?.seq}`,
          );
        }
        if (guards("payload") && approval.payloadHash !== hash) {
          throw new ActRefusal(
            "payload_changed",
            `The payload isn't the one approved at seq ${approvalSeq} on run "${runId}": its hash is ${hash}, not ${approval.payloadHash}`,
          );
        }
        // Held here as well as at approval: the ledger takes an approval from any writer.
        if (guards("settlement")) {
          await refuseUnsettled(ledger, [...new Set([runId, ...approval.inputs])], "performed");
        }
        const result = await attempt(act, payload);
        // Recorded after the attempt, since only then is there a receipt or an error. Should the
        // process stop between the two, the approval reads as unused; see `exclusive`.
        await ledger.append({
          type: "act_performed",
          runId,
          at: now(),
          by: { kind: "automated", name: act.name },
          act: act.name,
          payloadHash: hash,
          approvalSeq,
          result: result.ok ? { ok: true, ...recordable(result.receipt) } : result,
        });
        return result;
      });
    },
  };
}

function hashOf(act: AnyAct, payload: unknown): string {
  const parsed = act.payload.safeParse(payload);
  if (!parsed.success) {
    throw new ActRefusal(
      "invalid_payload",
      `Not a payload for ${act.name}: ${parsed.error.message}`,
    );
  }
  return payloadHash(act, payload);
}

async function refuseUnsettled(
  ledger: Ledger,
  runs: readonly string[],
  what: "approved" | "performed",
): Promise<void> {
  const open: string[] = [];
  for (const runId of runs) {
    const events = await ledger.events(runId);
    if (!events.some((event) => event.type === "settled")) {
      open.push(events.length === 0 ? `${runId} (not started)` : runId);
    }
  }
  if (open.length > 0) {
    throw new ActRefusal(
      "inputs_unsettled",
      `An act is ${what} only once every run it draws on has settled; these haven't: ${open.join(", ")}`,
    );
  }
}

async function attempt(act: AnyAct, payload: unknown): Promise<ActResult> {
  try {
    return { ok: true, receipt: await act.perform(payload) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: message === "" ? `${act.name} failed without a message` : message };
  }
}

type Recorded = Extract<LedgerEventOf<"act_performed">["result"], { ok: true }>;

/**
 * The receipt as JSON, which is all the ledger keeps. One with no JSON form, such as a cycle, is
 * left out rather than lose the record that the act ran.
 */
function recordable(receipt: unknown): Pick<Recorded, "receipt"> {
  if (receipt === undefined) return {};
  try {
    const text = JSON.stringify(receipt);
    return text === undefined ? {} : { receipt: JSON.parse(text) };
  } catch {
    return {};
  }
}

/**
 * Work on one approval takes turns, from reading whether it's used to recording the attempt, so
 * two performs racing on one approval can't both run. The turns are kept per ledger object, so
 * every runner in this process over that ledger shares them.
 *
 * That holds within one process. Several processes performing on one ledger can still both read
 * an approval as unused and both run, since the ledger has no conditional append to stop the
 * second: the same gap the spot-check count has. Closing it needs the ledger to take a claim
 * before the attempt, refused when the approval already has one (as SQLite refuses a second
 * settlement with a unique index), with the attempt's outcome recorded after. The claim would
 * also mark an approval whose process stopped mid-attempt as used, which recording only after
 * the attempt can't.
 */
const turns = new WeakMap<Ledger, Map<string, Promise<unknown>>>();

function exclusive<T>(ledger: Ledger, key: string, work: () => Promise<T>): Promise<T> {
  let tails = turns.get(ledger);
  if (tails === undefined) {
    tails = new Map();
    turns.set(ledger, tails);
  }
  const queue = tails;
  const next = (queue.get(key) ?? Promise.resolve()).then(work, work);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  queue.set(key, tail);
  void tail.then(() => {
    if (queue.get(key) === tail) queue.delete(key);
  });
  return next;
}
