import type { StoredEvent, StoredEventOf } from "../ledger/index.ts";
import type { ActApproval, AnyAct } from "./types.ts";

/** One approval on a run, with what was attempted under it: at most once, as the runner allows. */
export interface ApprovedAct {
  readonly approval: ActApproval;
  readonly performed: readonly StoredEventOf<"act_performed">[];
}

/**
 * A run's act approvals in the order they were given, each with the attempts made under it. The
 * runner reads an approval's state from here, so what the CLI shows a person is what the runner
 * would act on.
 */
export function actsOf(events: readonly StoredEvent[]): ApprovedAct[] {
  const bySeq = new Map<
    number,
    { approval: ActApproval; performed: StoredEventOf<"act_performed">[] }
  >();
  for (const event of events) {
    if (event.type === "act_approved") {
      bySeq.set(event.seq, { approval: approvalOf(event), performed: [] });
    } else if (event.type === "act_performed") {
      bySeq.get(event.approvalSeq)?.performed.push(event);
    }
  }
  return [...bySeq.values()];
}

export function approvalOf(event: StoredEventOf<"act_approved">): ActApproval {
  return {
    act: event.act,
    payloadHash: event.payloadHash,
    inputs: event.inputs,
    by: event.by,
    runId: event.runId,
    seq: event.seq,
  };
}

/**
 * Whether a module's export is an act. Acts carry no brand, unlike contracts, so it goes by
 * shape: a name, a description, a schema to parse the payload, and the call that performs it.
 */
export function isAct(value: unknown): value is AnyAct {
  if (typeof value !== "object" || value === null) return false;
  const act = value as Record<string, unknown>;
  const payload = act.payload as { safeParse?: unknown } | null | undefined;
  return (
    typeof act.name === "string" &&
    typeof act.description === "string" &&
    typeof payload?.safeParse === "function" &&
    typeof act.perform === "function"
  );
}
