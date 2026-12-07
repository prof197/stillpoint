import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, STILLPOINT_VERSION } from "../../contract/index.ts";
import { type LedgerEvent, MemoryLedger, type UpstreamLink } from "../../ledger/index.ts";
import { buildCase, formatCase } from "./build.ts";

// Totals over parts, recorded as the loop records a chain at assist. A total counts toward its
// population's agreement only when the amounts it read settled as they were given to it.

const part = defineContract({
  name: "toy_part",
  version: 1,
  source: import.meta.url,
  description: "One part's amount and a memo.",
  input: z.object({ partId: z.string() }),
  fields: { amount: derived(z.number().int()), memo: derived(z.string()) },
  checks: [],
});

const total = defineContract({
  name: "toy_total",
  version: 1,
  source: import.meta.url,
  description: "The sum of several parts.",
  input: z.object({ parts: z.array(z.object({ amount: z.number().int() })) }),
  dependsOn: { parts: { contract: "toy_part", fields: ["amount"], many: true } },
  fields: { total: derived(z.number().int()) },
  checks: [],
});

const contracts = [part, total];
const by = { kind: "person", name: "reviewer-one" } as const;
const agent = { kind: "agent" } as const;
const clean = () => ({ outcome: "valid" as const, findings: [], missing: [] });

type Decision =
  | { readonly action: "approve" }
  | { readonly action: "correct"; readonly values: Record<string, number | string> }
  | { readonly action: "reject" };

let tick = 0;
const now = () => new Date(Date.UTC(2026, 2, 1, 9, 0, tick++)).toISOString();

/** One run: started, offered, submitted at assist, and decided if a decision is given. */
async function record(
  ledger: MemoryLedger,
  runId: string,
  contract: typeof part | typeof total,
  values: Record<string, number | string>,
  decision?: Decision,
  upstream?: UpstreamLink,
): Promise<void> {
  const append = (event: LedgerEvent) => ledger.append(event);
  await append({
    type: "run_started",
    runId,
    at: now(),
    by: agent,
    contract: { name: contract.name, version: contract.version },
    stillpoint: STILLPOINT_VERSION,
    input: upstream === undefined ? { partId: "part-001" } : { parts: [{ ...upstream.values }] },
    population: `${contract.name}@1`,
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
    ...(upstream === undefined ? {} : { upstream: [upstream] }),
  });
  const draft = { values, citations: {} };
  await append({
    type: "offer_made",
    runId,
    at: now(),
    by: agent,
    sent: draft,
    supplied: [],
    draft,
    validation: clean(),
  });
  await append({
    type: "submitted",
    runId,
    at: now(),
    by: agent,
    mode: "complete",
    offerSeq: 2,
    result: "review",
    reasons: [{ kind: "assist" }],
  });
  if (decision === undefined) return;
  if (decision.action === "reject") {
    await append({
      type: "reviewed",
      runId,
      at: now(),
      by,
      action: "reject",
      offerSeq: 2,
      verdicts: [],
      changes: [],
      reason: "Wrong part.",
    });
    return;
  }
  let offerSeq = 2;
  let settled = values;
  if (decision.action === "correct") {
    settled = { ...values, ...decision.values };
    await append({
      type: "offer_made",
      runId,
      at: now(),
      by,
      sent: { values: decision.values, citations: {} },
      supplied: [],
      draft: { values: settled, citations: {} },
      validation: clean(),
    });
    offerSeq = 4;
  }
  const reviewed = await append({
    type: "reviewed",
    runId,
    at: now(),
    by,
    action: decision.action,
    offerSeq,
    verdicts: [],
    changes:
      decision.action === "correct"
        ? Object.entries(decision.values).map(([field, after]) => ({
            field,
            before: values[field] ?? null,
            after,
          }))
        : [],
  });
  await append({
    type: "settled",
    runId,
    at: now(),
    by,
    offerSeq,
    values: settled,
    via: { type: "reviewed", seq: reviewed.seq },
  });
}

const linkTo = (runId: string, amount: number): UpstreamLink => ({
  dependency: "parts",
  runId,
  offerSeq: 2,
  values: { amount },
  sourceId: "upstream-parts-1",
  requirePriorSettlement: false,
});

async function chains() {
  const ledger = new MemoryLedger();
  const memo = { amount: 300, memo: "synthetic" };
  // Accepted unchanged: counts.
  await record(ledger, "part-run-1", part, memo, { action: "approve" });
  await record(
    ledger,
    "total-run-1",
    total,
    { total: 300 },
    { action: "approve" },
    linkTo("part-run-1", 300),
  );
  // The part's memo, which no total reads, corrected: counts.
  await record(ledger, "part-run-2", part, memo, { action: "correct", values: { memo: "fixed" } });
  await record(
    ledger,
    "total-run-2",
    total,
    { total: 300 },
    { action: "approve" },
    linkTo("part-run-2", 300),
  );
  // The amount the total read corrected: left out, though its own review changed nothing.
  await record(ledger, "part-run-3", part, memo, { action: "correct", values: { amount: 350 } });
  await record(
    ledger,
    "total-run-3",
    total,
    { total: 350 },
    { action: "approve" },
    linkTo("part-run-3", 300),
  );
  // Its part still waits for a decision: left out until it settles as given.
  await record(ledger, "part-run-4", part, memo);
  await record(
    ledger,
    "total-run-4",
    total,
    { total: 300 },
    { action: "approve" },
    linkTo("part-run-4", 300),
  );
  // Its part was rejected.
  await record(ledger, "part-run-5", part, memo, { action: "reject" });
  await record(
    ledger,
    "total-run-5",
    total,
    { total: 300 },
    { action: "approve" },
    linkTo("part-run-5", 300),
  );
  // Never reviewed: not evidence either way, so not listed.
  await record(ledger, "total-run-6", total, { total: 300 }, undefined, linkTo("part-run-4", 300));
  return ledger;
}

const at = "2026-03-02T09:00:00.000Z";

describe("a downstream population's case", () => {
  it("counts only runs whose upstream fields settled as given, and lists the rest with why", async () => {
    const ledger = await chains();
    const shown = await buildCase(ledger, "toy_total@1", { contracts, at });
    expect(shown.agreement[0]).toMatchObject({ reviewer: "person", clean: 2, agreed: 2 });
    expect(shown.upstreamOut?.map(({ runId, upstream }) => [runId, upstream])).toEqual([
      [
        "total-run-3",
        [{ runId: "part-run-3", dependency: "parts", why: "changed", fields: ["amount"] }],
      ],
      ["total-run-4", [{ runId: "part-run-4", dependency: "parts", why: "unsettled", fields: [] }]],
      ["total-run-5", [{ runId: "part-run-5", dependency: "parts", why: "rejected", fields: [] }]],
    ]);
    expect(formatCase(shown)).toEqual(
      expect.arrayContaining([
        "Left out for their upstream runs, since their agent worked from values that never stood:",
        "  total-run-3: amount of part-run-3 (parts) changed before settling",
        "  total-run-4: part-run-4 (parts) hasn't settled",
        "  total-run-5: part-run-5 (parts) was rejected",
      ]),
    );
  });

  it("reads the upstream runs as of the instant, like the rest of the case", async () => {
    tick = 0;
    const ledger = new MemoryLedger();
    const link = linkTo("part-run-1", 300);
    // The total is approved first, seconds 0 to 4; its part is approved after, seconds 5 to 9.
    await record(ledger, "total-run-1", total, { total: 300 }, { action: "approve" }, link);
    await record(
      ledger,
      "part-run-1",
      part,
      { amount: 300, memo: "synthetic" },
      {
        action: "approve",
      },
    );
    const read = (second: number) =>
      buildCase(ledger, "toy_total@1", {
        contracts,
        at: new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString(),
      });
    const before = await read(6);
    expect(before.upstreamOut?.map(({ upstream }) => upstream[0]?.why)).toEqual(["unsettled"]);
    expect(before.agreement[0]?.clean).toBe(0);
    const after = await read(9);
    expect(after.upstreamOut).toEqual([]);
    expect(after.agreement[0]).toMatchObject({ clean: 1, agreed: 1 });
  });

  it("leaves a contract without dependencies its case as it was", async () => {
    const ledger = await chains();
    const shown = await buildCase(ledger, "toy_part@1", { contracts, at });
    expect(shown).not.toHaveProperty("upstreamOut");
    expect(formatCase(shown).some((line) => line.startsWith("Left out"))).toBe(false);
  });
});
