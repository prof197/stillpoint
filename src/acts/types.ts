import type { z } from "zod";
import { hashJson } from "../contract/index.ts";
import type { Ledger, Person } from "../ledger/index.ts";

/**
 * An irreversible act: something done outside stillpoint with settled work, which can't be
 * undone once done, such as sending payment requests. It runs only under a person's approval
 * bound to a hash of its exact payload, and never before every run the payload draws on has
 * settled. A step that writes to an outside system is declared an act, unless its downstream
 * dependency requires its upstream runs to settle first.
 */
export interface Act<P extends z.ZodType = z.ZodType, R = unknown> {
  /** Lower snake case; the ledger records approvals and performances under it. */
  readonly name: string;
  readonly description: string;
  /** The payload's schema. A payload is parsed before it's hashed, approved or performed. */
  readonly payload: P;
  /**
   * Does the act, and returns a receipt the ledger keeps. Only the act runner calls it, and only
   * once both guards hold.
   */
  // A method, not a function property, so an act with a narrower payload is still an AnyAct.
  perform(payload: z.output<P>): Promise<R>;
}

// biome-ignore lint/suspicious/noExplicitAny: any act, whatever its payload
export type AnyAct = Act<z.ZodType, any>;

/**
 * The hash an approval binds to: the act's name and its parsed payload, as canonical JSON, so
 * key order can't change it and the same payload for another act can't borrow an approval.
 */
export function payloadHash(act: AnyAct, payload: unknown): string {
  return hashJson({ act: act.name, payload: act.payload.parse(payload) as z.core.util.JSONType });
}

/** A person's approval of one act's exact payload, as the ledger holds it. */
export interface ActApproval {
  readonly act: string;
  readonly payloadHash: string;
  /** Every run whose settled work the payload draws on. */
  readonly inputs: readonly string[];
  readonly by: Person;
  /** Where it's recorded: the run whose work the act carries out, and the event's seq. */
  readonly runId: string;
  readonly seq: number;
}

/** What performing an act did: its receipt, or why it failed. Either way it's recorded. */
export type ActResult =
  | { readonly ok: true; readonly receipt: unknown }
  | { readonly ok: false; readonly error: string };

export type ActRefusalCode =
  /** The payload doesn't parse under the act's schema. */
  | "invalid_payload"
  /** No approval names this act on this run, or the one named doesn't exist. */
  | "unapproved"
  /** The payload's hash isn't the one the approval bound: it changed since a person saw it. */
  | "payload_changed"
  /** A run the payload draws on hasn't settled. */
  | "inputs_unsettled"
  /** The approval already let one performance through. */
  | "approval_used";

/** Why the act runner refused to perform an act. Nothing reached the outside system. */
export class ActRefusal extends Error {
  readonly code: ActRefusalCode;

  constructor(code: ActRefusalCode, message: string) {
    super(message);
    this.name = "ActRefusal";
    this.code = code;
  }
}

/** What runs acts: the only way an act's `perform` is called. */
export interface ActRunner {
  /**
   * Records a person's approval of the act on this exact payload, on the run whose work it
   * carries out, naming every run the payload draws on.
   */
  approve(
    act: AnyAct,
    request: {
      readonly runId: string;
      readonly inputs: readonly string[];
      readonly payload: unknown;
      readonly by: string;
    },
  ): Promise<ActApproval>;
  /**
   * Performs the act under the approval at `approvalSeq` and records what happened. Refuses with
   * ActRefusal, calling nothing, unless the payload hashes to what the approval bound, every
   * input has settled, and the approval hasn't been used.
   */
  perform(
    act: AnyAct,
    request: { readonly runId: string; readonly approvalSeq: number; readonly payload: unknown },
  ): Promise<ActResult>;
}

/** What an act runner runs on. The clock is passed in, so tests repeat. */
export interface ActRunnerOptions {
  readonly ledger: Ledger;
  readonly now: () => string;
}
