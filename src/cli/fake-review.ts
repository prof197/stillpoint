import type { StoredEvent } from "../ledger/index.ts";
import {
  explainReason,
  type ReviewApi,
  type ReviewResult,
  type RunDetail,
  type RunView,
} from "../loop/index.ts";

/**
 * A review API with canned answers that records every call, for the CLI's tests. The CLI is
 * built against the interface, so it can't lean on any one implementation's behavior.
 */
export class FakeReview implements ReviewApi {
  readonly calls: [string, ...unknown[]][] = [];
  runs: RunView[] = [];
  details = new Map<string, RunDetail>();
  result: ReviewResult = { status: "settled", values: {}, blockers: [], missing: [] };

  async waiting(filter?: { readonly population?: string }): Promise<readonly RunView[]> {
    this.calls.push(["waiting", filter]);
    return this.runs.filter(
      (run) => filter?.population === undefined || run.population === filter.population,
    );
  }

  async show(runId: string): Promise<RunDetail> {
    this.calls.push(["show", runId]);
    const detail = this.details.get(runId);
    if (detail === undefined) throw new Error(`No run "${runId}"`);
    return detail;
  }

  async approve(runId: string, input: unknown): Promise<ReviewResult> {
    this.calls.push(["approve", runId, input]);
    return this.result;
  }

  async correct(runId: string, input: unknown): Promise<ReviewResult> {
    this.calls.push(["correct", runId, input]);
    return this.result;
  }

  async reject(runId: string, input: unknown): Promise<ReviewResult> {
    this.calls.push(["reject", runId, input]);
    return this.result;
  }
}

const AT = "2026-01-05T09:00:00+00:00";
const POPULATION = "order_total@2 label=trial";

/** A run in review: one lookup, one supplied note, one offer with a flag, and its submit. */
export function sampleRun(runId = "run-001"): RunDetail {
  const history: StoredEvent[] = [
    {
      seq: 1,
      type: "run_started",
      runId,
      at: AT,
      by: { kind: "agent" },
      contract: { name: "order_total", version: 2 },
      stillpoint: "0.0.0",
      input: { orderId: "order-001" },
      label: "trial",
      population: POPULATION,
      blockedSubmitLimit: 3,
      idleLimitHours: 24,
    },
    {
      seq: 2,
      type: "lookup_called",
      runId,
      at: AT,
      by: { kind: "agent" },
      lookup: "get_order",
      args: { orderId: "order-001" },
      result: { ok: true, sourceId: "src-1", content: { lines: [] }, contentHash: "0".repeat(64) },
    },
    {
      seq: 3,
      type: "offer_made",
      runId,
      at: AT,
      by: { kind: "agent" },
      sent: { values: {}, citations: {} },
      supplied: [{ sourceId: "note-1", content: "Freight is free", contentHash: "1".repeat(64) }],
      draft: draft(),
      validation: {
        outcome: "valid",
        findings: [flag("total_is_round", ["totalCents"]), flag("qty_sane", ["lines.0.qty"])],
        missing: [],
      },
    },
    {
      seq: 4,
      type: "submitted",
      runId,
      at: AT,
      by: { kind: "agent" },
      mode: "complete",
      offerSeq: 3,
      result: "review",
      reasons: reasons(),
    },
  ];
  return {
    view: {
      runId,
      contract: { name: "order_total", version: 2 },
      population: POPULATION,
      status: "review",
      reasons: reasons(),
    },
    draft: draft(),
    offerSeq: 3,
    history,
  };
}

function draft(): RunDetail["draft"] & object {
  return {
    values: { totalCents: 5000, freightCents: 0, lines: [{ sku: "sku-001", qty: 5 }] },
    citations: {
      totalCents: [{ source: "src-1" }],
      freightCents: [{ source: "note-1" }],
      "lines.0.qty": [{ source: "src-1", at: "lines.0.quantity" }],
    },
  };
}

function flag(checkId: string, path: string[]) {
  return {
    checkId,
    checkKind: "contract" as const,
    severity: "flag" as const,
    path,
    message: `${checkId} looks off`,
  };
}

function reasons(): RunView["reasons"] {
  return [
    explainReason({ kind: "assist" }),
    explainReason({ kind: "flag", finding: flag("total_is_round", ["totalCents"]) }),
    explainReason({ kind: "flag", finding: flag("qty_sane", ["lines.0.qty"]) }),
  ];
}
