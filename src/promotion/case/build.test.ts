import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  defineContract,
  derived,
  extracted,
  hashJson,
  lookup,
  STILLPOINT_VERSION,
} from "../../contract/index.ts";
import {
  type LedgerEvent,
  MemoryLedger,
  populationKey,
  type Reason,
  type Reviewer,
  recordFinding,
} from "../../ledger/index.ts";
import { agentViewHash } from "../../schema/index.ts";
import { CLIENT_CALLOUT } from "../../stats/index.ts";
import { validate } from "../../validate/index.ts";
import { lowerBound } from "./bound.ts";
import { buildCase, formatCase } from "./build.ts";
import { caseHash } from "./hash.ts";
import type { CaseOptions } from "./types.ts";

const ORDER = { customer: "Customer 1", total: 3000 };

const getOrder = lookup({
  name: "get_order",
  description: "One order by id.",
  input: z.object({ orderId: z.string().min(1) }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: async () => ORDER,
});

const totalMatchesOrder = {
  id: "total_matches_order",
  severity: "blocker" as const,
  covers: ["total"] as const,
  run: (
    values: { total: number },
    context: { recorded: (name: "get_order") => readonly unknown[] },
  ) => {
    const call = context.recorded("get_order").at(-1) as { result: { total: number } } | undefined;
    return call === undefined || values.total === call.result.total
      ? []
      : [{ path: "total", message: `The order's total is ${call.result.total}` }];
  },
};

const definition = {
  name: "order_note",
  source: import.meta.url,
  description: "One order's customer and total, with a note for the file.",
  input: z.object({ orderId: z.string().min(1) }),
  lookups: [getOrder],
};

const v1 = defineContract({
  ...definition,
  version: 1,
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int()),
    note: derived(z.string()),
  },
  checks: [totalMatchesOrder],
});

/** A check-only change: the agent sees the same contract, and a note must now say it's paid. */
const notePaid = {
  id: "note_says_paid",
  severity: "flag" as const,
  covers: ["note"] as const,
  run: (values: { note: string }) =>
    /paid/i.test(values.note) ? [] : [{ path: "note", message: "The note doesn't say paid" }],
};
const v2 = defineContract({
  ...definition,
  version: 2,
  fields: v1.fields,
  checks: [totalMatchesOrder, notePaid],
});

/** A change the agent sees: the note's description, with the same new check. */
const v2Described = defineContract({
  ...definition,
  version: 2,
  fields: {
    customer: extracted(z.string()),
    total: derived(z.number().int()),
    note: derived(z.string().describe("A note for the file, saying whether it's paid.")),
  },
  checks: [totalMatchesOrder, notePaid],
});

type Json = z.core.util.JSONType;

const KNOWN: Reviewer = { kind: "automated", name: "known-values" };
const person = (name: string): Reviewer => ({ kind: "person", name });

type Review =
  | { readonly action: "approve"; readonly by: Reviewer }
  | {
      readonly action: "correct";
      readonly by: Reviewer;
      readonly values: Record<string, Json>;
      readonly note?: string;
    }
  | { readonly action: "reject"; readonly by: Reviewer; readonly reason: string };

interface RunSpec {
  readonly runId: string;
  readonly contract: AnyContract;
  /** Minutes after the first of March, 09:00. */
  readonly minute: number;
  readonly note?: string;
  readonly total?: number;
  /** Leave the note uncited, so the built-in flag fires. */
  readonly uncited?: boolean;
  readonly mode?: "complete" | "as_is";
  readonly review?: Review;
  readonly unjudged?: readonly string[];
  readonly client?: { readonly name: string; readonly version: string };
  readonly label?: string;
  /** Record no agent view, as runs did before it existed. */
  readonly noView?: boolean;
  readonly spotCheck?: boolean;
}

const at = (minute: number, second = 0) =>
  new Date(Date.UTC(2026, 2, 1, 9, minute, second)).toISOString();

/**
 * Appends one run as the loop would record it: its start, one lookup, the agent's offer judged
 * by the run's contract, a submit routed by that judgment at assist, and the review.
 */
async function record(ledger: MemoryLedger, spec: RunSpec): Promise<void> {
  const { runId, contract } = spec;
  let second = 0;
  const when = () => at(spec.minute, second++);
  const agent = { kind: "agent" } as const;
  const input = { orderId: "order-001" };
  const append = (event: LedgerEvent) => ledger.append(event);
  await append({
    type: "run_started",
    runId,
    at: when(),
    by: agent,
    contract: { name: contract.name, version: contract.version },
    stillpoint: STILLPOINT_VERSION,
    input,
    ...(spec.client === undefined ? {} : { client: spec.client }),
    ...(spec.label === undefined ? {} : { label: spec.label }),
    population: populationKey({ contract, client: spec.client, label: spec.label }),
    blockedSubmitLimit: 3,
    idleLimitHours: 24,
    ...(spec.noView ? {} : { agentView: agentViewHash(contract) }),
  });
  const startedAt = at(spec.minute);
  await append({
    type: "lookup_called",
    runId,
    at: when(),
    by: agent,
    lookup: "get_order",
    args: input,
    result: { ok: true, sourceId: "get_order-1", content: ORDER, contentHash: hashJson(ORDER) },
  });
  const draft = {
    values: { customer: "Customer 1", total: spec.total ?? 3000, note: spec.note ?? "Paid." },
    citations: {
      customer: [{ source: "get_order-1", at: "customer" }],
      total: [{ source: "get_order-1", at: "total" }],
      ...(spec.uncited ? {} : { note: [{ source: "get_order-1" }] }),
    },
  };
  const validation = validate(contract, draft, {
    input,
    startedAt,
    sources: [
      { id: "get_order-1", kind: "lookup", lookup: "get_order", args: input, content: ORDER },
    ],
  });
  const findings = validation.findings.map(recordFinding);
  await append({
    type: "offer_made",
    runId,
    at: when(),
    by: agent,
    sent: draft,
    supplied: [],
    draft,
    validation: { outcome: validation.outcome, findings, missing: [...validation.missing] },
  });
  const mode = spec.mode ?? "complete";
  const blockers = findings.filter((finding) => finding.severity === "blocker");
  const reasons: Reason[] = [
    ...blockers.map((finding): Reason => ({ kind: "blocker", finding })),
    ...findings
      .filter((finding) => finding.severity === "flag")
      .map((finding): Reason => ({ kind: "flag", finding })),
    ...(mode === "as_is" ? [{ kind: "as_is" } as const] : []),
    // A blocked draft reaches a person only once the run is exhausted.
    ...(blockers.length > 0
      ? [{ kind: "exhausted", blockedSubmits: 3, limit: 3 } as const]
      : [
          spec.spotCheck
            ? ({ kind: "spot_check", every: 20 } as const)
            : ({ kind: "assist" } as const),
        ]),
  ];
  await append({
    type: "submitted",
    runId,
    at: when(),
    by: agent,
    mode,
    offerSeq: 3,
    result: "review",
    reasons,
  });

  const review = spec.review;
  if (review === undefined) return;
  const unjudged = spec.unjudged === undefined ? {} : { unjudged: [...spec.unjudged] };
  if (review.action === "reject") {
    await append({
      type: "reviewed",
      runId,
      at: when(),
      by: review.by,
      action: "reject",
      offerSeq: 3,
      verdicts: [],
      changes: [],
      reason: review.reason,
    });
    return;
  }
  let offerSeq = 3;
  let values: Record<string, Json> = draft.values;
  if (review.action === "correct") {
    values = { ...draft.values, ...review.values };
    await append({
      type: "offer_made",
      runId,
      at: when(),
      by: review.by,
      sent: { values: review.values, citations: {} },
      supplied: [],
      draft: { values, citations: draft.citations },
      validation: { outcome: "valid", findings: [], missing: [] },
    });
    offerSeq = 5;
  }
  const before: Record<string, Json> = draft.values;
  const reviewed = await append({
    type: "reviewed",
    runId,
    at: when(),
    by: review.by,
    action: review.action,
    offerSeq,
    verdicts: [],
    changes:
      review.action === "correct"
        ? Object.entries(review.values).map(([field, after]) => ({
            field,
            ...(before[field] === undefined ? {} : { before: before[field] }),
            after,
            ...(review.note === undefined ? {} : { note: review.note }),
          }))
        : [],
    ...unjudged,
  });
  await append({
    type: "settled",
    runId,
    at: when(),
    by: review.by,
    offerSeq,
    values,
    via: { type: "reviewed", seq: reviewed.seq },
  });
}

const P1 = "order_note@1";
const P2 = "order_note@2";
const READ_AT = "2026-03-02T09:00:00.000Z";
const options = (
  contracts: readonly AnyContract[],
  more: Partial<CaseOptions> = {},
): CaseOptions => ({
  contracts,
  at: READ_AT,
  ...more,
});

describe("buildCase: the lead", () => {
  it("counts each reviewer kind on its own row, never pooled, naming the approvers", async () => {
    const ledger = new MemoryLedger();
    const one = person("reviewer-one");
    const two = person("reviewer-two");
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      review: { action: "approve", by: two },
    });
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 3,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-004",
      contract: v1,
      minute: 4,
      review: { action: "correct", by: one, values: { note: "Paid in full." }, note: "fuller" },
    });
    await record(ledger, {
      runId: "run-005",
      contract: v1,
      minute: 5,
      review: { action: "reject", by: two, reason: "Wrong order." },
    });
    // Flagged, sent as is and exhausted runs aren't clean: auto wouldn't have settled them.
    await record(ledger, {
      runId: "run-006",
      contract: v1,
      minute: 6,
      uncited: true,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-007",
      contract: v1,
      minute: 7,
      mode: "as_is",
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-008",
      contract: v1,
      minute: 8,
      total: 3100,
      review: { action: "correct", by: one, values: { total: 3000 } },
    });
    // Unreviewed runs don't count either.
    await record(ledger, { runId: "run-009", contract: v1, minute: 9 });
    for (let i = 0; i < 10; i++) {
      await record(ledger, {
        runId: `run-1${String(i).padStart(2, "0")}`,
        contract: v1,
        minute: 10 + i,
        review: { action: "approve", by: KNOWN },
        unjudged: ["note"],
      });
    }

    const shown = await buildCase(ledger, P1, options([v1]));
    const [people, automated] = shown.agreement;
    expect(shown.agreement).toHaveLength(2);
    expect(people).toMatchObject({
      reviewer: "person",
      clean: 5,
      agreed: 3,
      live: 5,
      replayed: 0,
      approvers: [
        { name: "reviewer-one", runs: 2 },
        { name: "reviewer-two", runs: 1 },
      ],
      disagreed: [
        { runId: "run-004", action: "correct", fields: ["note"], evidence: "live" },
        { runId: "run-005", action: "reject", fields: [], evidence: "live" },
      ],
      unjudged: [],
    });
    expect(people?.lowerBound).toBe(lowerBound(3, 5));
    expect(automated).toMatchObject({
      reviewer: "automated",
      clean: 10,
      agreed: 10,
      approvers: [{ name: "known-values", runs: 10 }],
      disagreed: [],
      unjudged: ["note"],
    });
    expect(automated?.lowerBound).toBeCloseTo(0.7411, 4);
    expect(shown.unread.unjudged).toEqual([
      { reviewer: "person", fields: [] },
      { reviewer: "automated", fields: ["note"] },
    ]);
    expect(shown.rejects).toMatchObject([
      { runId: "run-005", reason: "Wrong order.", reviewer: two },
    ]);
    expect(shown.corrections.map((c) => [c.runId, c.field, c.before, c.after])).toEqual([
      ["run-004", "note", "Paid.", "Paid in full."],
      ["run-008", "total", 3100, 3000],
    ]);

    const lines = formatCase(shown);
    expect(lines).toContain(
      "Agreement, automated (known-values): 10 of 10 clean runs approved unchanged; at least 74.1% at 95% confidence",
    );
    expect(lines).toContain(
      `Agreement, people (reviewer-one, reviewer-two): 3 of 5 clean runs approved unchanged; at least ${((lowerBound(3, 5) ?? 0) * 100).toFixed(1)}% at 95% confidence`,
    );
  });

  it("shows only people's row, with no bound, when nothing has been reviewed", async () => {
    const ledger = new MemoryLedger();
    const shown = await buildCase(ledger, P1, options([v1]));
    expect(shown.agreement).toEqual([
      {
        reviewer: "person",
        clean: 0,
        agreed: 0,
        lowerBound: undefined,
        live: 0,
        replayed: 0,
        approvers: [],
        disagreed: [],
        unjudged: [],
      },
    ]);
    expect(shown.source).toEqual({ kind: "direct" });
    expect(shown.carryover).toMatchObject({ agentView: "no_earlier_version", counts: false });
    expect(shown.recency).toMatchObject({ firstRun: undefined, lastRun: undefined });
    expect(formatCase(shown)).toContain("Agreement, people: no clean runs reviewed");
  });

  it("counts spot-checked clean runs, which a person reviewed at auto", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      spotCheck: true,
      review: { action: "approve", by: person("reviewer-one") },
    });
    const shown = await buildCase(ledger, P1, options([v1]));
    expect(shown.agreement[0]).toMatchObject({ clean: 1, agreed: 1 });
  });

  it("refuses a population whose contract version isn't given", async () => {
    await expect(buildCase(new MemoryLedger(), P2, options([v1]))).rejects.toThrow(
      /needs order_note version 2/,
    );
    await expect(buildCase(new MemoryLedger(), "order_note", options([v1]))).rejects.toThrow(
      /isn't a population key/,
    );
  });
});

describe("buildCase: withdrawn and unjudged labels", () => {
  it("marks withdrawn corrections and counts their fields as unjudged on that run", async () => {
    const ledger = new MemoryLedger();
    // Only the withdrawn field changed: neither agreed nor disagreed, so it leaves the count.
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      review: { action: "correct", by: KNOWN, values: { note: "Paid in full." } },
    });
    // One field withdrawn, one not: still a disagreement, on the field that stands.
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      review: {
        action: "correct",
        by: KNOWN,
        values: { note: "Paid in full.", customer: "Customer 2" },
      },
    });
    // An approval whose total label was withdrawn still agrees, but didn't judge total.
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 3,
      review: { action: "approve", by: KNOWN },
    });
    // A review recorded before reviews could name their unjudged fields.
    await record(ledger, {
      runId: "run-004",
      contract: v1,
      minute: 4,
      review: { action: "approve", by: KNOWN },
    });

    const withdrawn: CaseOptions["withdrawn"] = (runId) =>
      runId === "run-001" || runId === "run-002"
        ? { fields: ["note"], reason: "The right note was mistyped" }
        : runId === "run-003"
          ? { fields: ["total"], reason: "The right total was stale" }
          : undefined;
    const unjudged: CaseOptions["unjudged"] = (runId) =>
      runId === "run-004" ? ["customer"] : undefined;
    const shown = await buildCase(ledger, P1, options([v1], { withdrawn, unjudged }));

    const automated = shown.agreement.find((row) => row.reviewer === "automated");
    expect(automated).toMatchObject({
      clean: 3,
      agreed: 2,
      disagreed: [{ runId: "run-002", action: "correct", fields: ["customer"] }],
      unjudged: ["customer", "total", "note"],
    });
    expect(shown.corrections.map((c) => [c.runId, c.field, c.withdrawn])).toEqual([
      ["run-001", "note", "The right note was mistyped"],
      ["run-002", "note", "The right note was mistyped"],
      ["run-002", "customer", undefined],
    ]);
    // A withdrawn label counts neither as reviewed nor as corrected in the field's rate.
    const rate = (field: string) =>
      shown.rates.find((r) => r.field === field && r.reviewer === "automated")?.windows;
    expect(rate("note")).toEqual([{ corrected: 0, reviewed: 2 }]);
    expect(rate("total")).toEqual([{ corrected: 0, reviewed: 3 }]);
    expect(rate("customer")).toEqual([{ corrected: 1, reviewed: 3 }]);
    expect(formatCase(shown)).toContain(
      '  run-001 (live) note: "Paid." -> "Paid in full.", by known-values (automated) at 2026-03-01T09:01:05.000Z; withdrawn: The right note was mistyped',
    );
  });
});

describe("buildCase: carry-over across versions", () => {
  async function twoVersions(options: { noView?: boolean } = {}) {
    const ledger = new MemoryLedger();
    const one = person("reviewer-one");
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      note: "Paid in full.",
      review: { action: "approve", by: one },
      ...options,
    });
    // Clean under version 1, flagged under version 2's new check: replay moves it.
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      note: "Settled.",
      review: { action: "approve", by: one },
      ...options,
    });
    // Flagged under version 1 for an uncited note; still flagged under 2, so it hasn't moved.
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 3,
      uncited: true,
      review: { action: "approve", by: one },
      ...options,
    });
    return ledger;
  }

  it("replays an earlier version's runs after a check-only change and lists the moved", async () => {
    const ledger = await twoVersions();
    await record(ledger, {
      runId: "run-004",
      contract: v2,
      minute: 4,
      review: { action: "approve", by: person("reviewer-two") },
    });
    const shown = await buildCase(ledger, P2, options([v1, v2]));

    expect(shown.carryover).toMatchObject({
      from: [{ version: 1, population: P1 }],
      agentView: "same",
      counts: true,
      replayed: 3,
    });
    expect(shown.agreement[0]).toMatchObject({ clean: 2, agreed: 2, live: 1, replayed: 1 });
    expect(shown.moved).toEqual([
      {
        runId: "run-002",
        startedAt: at(2),
        version: 1,
        was: "clean",
        now: "findings",
        findings: [{ checkId: "note_says_paid", severity: "flag", path: ["note"] }],
        missing: [],
      },
    ]);
    expect(shown.beside).toEqual([]);
    expect(shown.carryover.line).toBe(
      "1 live and 1 replayed clean runs. Replayed runs ran under version 1 and were judged again under version 2; they count because the agent saw the same contract: only checks or code changed.",
    );
    expect(shown.recency.firstRun).toBe(at(1));
    expect(formatCase(shown)).toContain(
      "  run-002 (version 1): was clean, now findings: flag note_says_paid at note",
    );
  });

  it("works out an earlier version's view from its contract when its runs recorded none", async () => {
    const ledger = await twoVersions({ noView: true });
    const shown = await buildCase(ledger, P2, options([v1, v2]));
    expect(shown.carryover).toMatchObject({ agentView: "same", counts: true });
  });

  it("explains a view it can't work out, and carries nothing over", async () => {
    const ledger = await twoVersions({ noView: true });
    const shown = await buildCase(ledger, P2, options([v2]));
    expect(shown.carryover).toMatchObject({
      agentView: "unknown",
      counts: false,
      from: [],
      replayed: 0,
    });
    expect(shown.agreement[0]).toMatchObject({ clean: 0 });
    expect(shown.beside).toEqual([]);
    expect(shown.carryover.line).toBe(
      "0 clean runs, all live. Version 1's runs don't count: they recorded no agent view and version 1's contract wasn't given, so whether the agent saw the same contract can't be told; give that version's contract to judge them again.",
    );
  });

  it("shows a version whose agent view changed beside, never pooled, with replay's moved count", async () => {
    const ledger = await twoVersions();
    await record(ledger, {
      runId: "run-004",
      contract: v2Described,
      minute: 4,
      review: { action: "approve", by: person("reviewer-two") },
    });
    const shown = await buildCase(ledger, P2, options([v1, v2Described]));
    expect(shown.carryover).toMatchObject({
      agentView: "changed",
      counts: false,
      from: [],
      replayed: 0,
    });
    expect(shown.agreement[0]).toMatchObject({ clean: 1, live: 1, replayed: 0 });
    expect(shown.moved).toEqual([]);
    expect(shown.beside).toMatchObject([
      {
        population: P1,
        why: "previous_version",
        moved: 1,
        agreement: [{ reviewer: "person", clean: 2, agreed: 2 }],
      },
    ]);
    expect(shown.carryover.line).toBe(
      "1 clean run, all live. Version 1's runs don't count: the agent saw a different contract (its fields, descriptions or lookups changed), so they're shown beside, never pooled; replay moved 1 of its 3 reviewed runs.",
    );
    expect(formatCase(shown)).toContain(
      `  ${P1}: the previous contract version, whose agent view differs; replay moved 1 of its runs`,
    );
  });
});

describe("buildCase: a client we don't control", () => {
  it("carries the call-out, marks minor versions and shows the previous major beside", async () => {
    const ledger = new MemoryLedger();
    const one = person("reviewer-one");
    const label = "trial";
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      client: { name: "desk-client", version: "1.9.0" },
      label,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      client: { name: "desk-client", version: "2.1.0" },
      label,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 3,
      client: { name: "desk-client", version: "2.3.0" },
      label,
      review: { action: "approve", by: one },
    });
    // Another label isn't the same population's previous major.
    await record(ledger, {
      runId: "run-004",
      contract: v1,
      minute: 4,
      client: { name: "desk-client", version: "1.2.0" },
      review: { action: "approve", by: one },
    });

    const population = `${P1} client=desk-client@2 label=trial`;
    const shown = await buildCase(ledger, population, options([v1]));
    expect(shown.source).toEqual({
      kind: "client",
      name: "desk-client",
      major: "2",
      label,
      versions: ["2.1.0", "2.3.0"],
    });
    expect(shown.recency).toMatchObject({
      callout: CLIENT_CALLOUT,
      clientVersions: [
        { version: "2.1.0", runs: 1, firstRun: at(2) },
        { version: "2.3.0", runs: 1, firstRun: at(3) },
      ],
    });
    expect(shown.agreement[0]).toMatchObject({ clean: 2, agreed: 2 });
    expect(shown.beside).toMatchObject([
      {
        population: `${P1} client=desk-client@1 label=trial`,
        why: "previous_major",
        moved: undefined,
        agreement: [{ reviewer: "person", clean: 1, agreed: 1 }],
      },
    ]);
    const lines = formatCase(shown);
    expect(lines).toContain("  minor-version change: 2.1.0 -> 2.3.0 are pooled here");
    expect(lines).toContain(`  ${CLIENT_CALLOUT}`);
  });

  it("reads a population with no runs yet from its key", async () => {
    const shown = await buildCase(
      new MemoryLedger(),
      `${P1} client=desk-client@0.4 label=trial`,
      options([v1]),
    );
    expect(shown.source).toEqual({
      kind: "client",
      name: "desk-client",
      major: "0.4",
      label: "trial",
      versions: [],
    });
    expect(shown.recency.callout).toBe(CLIENT_CALLOUT);
  });
});

describe("buildCase: coverage, the table and the instant", () => {
  it("names the fields nothing checks and the checks on the rest", async () => {
    const shown = await buildCase(new MemoryLedger(), P2, options([v2]));
    expect(shown.coverage).toEqual({
      checked: [
        { field: "customer", checks: [{ id: "extracted_matches_source", severity: "blocker" }] },
        { field: "total", checks: [{ id: "total_matches_order", severity: "blocker" }] },
        { field: "note", checks: [{ id: "note_says_paid", severity: "flag" }] },
      ],
      unchecked: [],
    });
    const first = await buildCase(new MemoryLedger(), P1, options([v1]));
    expect(first.coverage.unchecked).toEqual(["note"]);
    expect(first.unread.unchecked).toEqual(["note"]);
    expect(first.ruleOfThree).toEqual([
      { agreement: 0.9, cleanRuns: 29 },
      { agreement: 0.95, cleanRuns: 59 },
      { agreement: 0.98, cleanRuns: 149 },
      { agreement: 0.99, cleanRuns: 299 },
    ]);
  });

  it("reads the ledger as it stood at the instant given", async () => {
    const ledger = new MemoryLedger();
    const one = person("reviewer-one");
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      review: { action: "approve", by: one },
    });
    // Reviewed a few seconds in: read before then, it's waiting.
    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 2,
      review: { action: "approve", by: one },
    });
    await record(ledger, {
      runId: "run-003",
      contract: v1,
      minute: 30,
      review: { action: "approve", by: one },
    });
    const decision = (when: string, from: "assist" | "auto", to: "assist" | "auto") =>
      ledger.decide({
        type: "decided",
        population: P1,
        at: when,
        by: { kind: "person", name: "reviewer-one" },
        action: from === to ? "keep" : from === "assist" ? "promote" : "demote",
        from,
        to,
        reason: "Synthetic decision.",
        case: { hash: hashJson({}), content: {} },
      });
    await decision(at(10), "assist", "auto");
    await decision(at(40), "auto", "assist");

    const shown = await buildCase(ledger, P1, options([v1], { at: at(2, 2) }));
    expect(shown.agreement[0]).toMatchObject({ clean: 1, agreed: 1 });
    expect(shown.rung).toBe("assist");
    expect(shown.decisions).toEqual([]);

    const later = await buildCase(ledger, P1, options([v1], { at: at(35) }));
    expect(later.agreement[0]).toMatchObject({ clean: 3 });
    expect(later.rung).toBe("auto");
    expect(later.decisions).toEqual([
      {
        at: at(10),
        by: "reviewer-one",
        action: "promote",
        from: "assist",
        to: "auto",
        reason: "Synthetic decision.",
        caseHash: hashJson({}),
      },
    ]);
    expect(later.recency).toMatchObject({
      firstRun: at(1),
      lastRun: at(30),
      lastReview: at(30, 4),
    });
  });

  it("hashes the same at two instants with no new events between them, and differently after one", async () => {
    const ledger = new MemoryLedger();
    const one = person("reviewer-one");
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      review: { action: "approve", by: one },
    });
    // promote show prints the hash; promote builds the case again a minute or a day later.
    const shown = await buildCase(ledger, P1, options([v1], { at: at(10) }));
    const rebuilt = await buildCase(ledger, P1, options([v1], { at: at(20) }));
    expect(rebuilt.readAt).not.toBe(shown.readAt);
    expect(caseHash(rebuilt)).toBe(caseHash(shown));

    await record(ledger, {
      runId: "run-002",
      contract: v1,
      minute: 25,
      review: { action: "approve", by: one },
    });
    const afterReview = await buildCase(ledger, P1, options([v1], { at: at(30) }));
    expect(caseHash(afterReview)).not.toBe(caseHash(shown));
  });

  it("formats the case in the order it's read", async () => {
    const ledger = new MemoryLedger();
    await record(ledger, {
      runId: "run-001",
      contract: v1,
      minute: 1,
      review: { action: "approve", by: person("reviewer-one") },
    });
    const lines = formatCase(await buildCase(ledger, P1, options([v1])));
    const order = [
      "Agreement, people (reviewer-one): 1 of 1 clean run approved unchanged; at least 5.0% at 95% confidence",
      "1 clean run, all live: no earlier version of the contract has runs in this population.",
      "Moved by replay: none",
      "Settled unread at auto:",
      "  checked by nothing: note",
      "Agreement in detail",
      "Coverage",
      "Clean runs it takes, every one agreed, at 95% confidence",
      "  98.0% agreement: 149 clean runs",
      "Recency",
      "Corrections",
      "Rejects",
      "Correction rate by field, in windows of reviews in run order",
      "  note (people): 0/1",
      "Decisions",
    ].map((line) => lines.indexOf(line));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe("buildCase: a fulfiller's qualification", () => {
  const qualification = (at: string, misses: { runId: string; fields: string[] }[] = []) => ({
    type: "qualified" as const,
    population: P1,
    at,
    by: KNOWN,
    contract: { name: "order_note", version: 1 },
    fulfiller: { name: "plain", version: 1, configHash: "cfg-1" },
    cases: { count: 4, hash: hashJson(["run-001.4"]) },
    reproduced: 4 - misses.length,
    misses: misses.map((miss) => ({ ...miss, reviewSeq: 4 })),
  });

  it("shows the latest replay as of the instant, and whether it qualifies", async () => {
    const ledger = new MemoryLedger();
    await ledger.qualify(qualification(at(1), [{ runId: "run-002", fields: ["note"] }]));
    await ledger.qualify(qualification(at(20)));

    const early = await buildCase(ledger, P1, options([v1], { at: at(5) }));
    expect(early.qualification).toEqual({
      at: at(1),
      by: "known-values",
      cases: 4,
      reproduced: 3,
      qualifies: false,
      misses: [{ runId: "run-002", reviewSeq: 4, fields: ["note"] }],
    });
    expect(formatCase(early)).toContain(
      `Not qualified by replay: reproduced 3 of 4 generated evals, so it may not fill the contract (${at(1)}, by known-values)`,
    );
    expect(formatCase(early)).toContain("  missed run-002 review 4: differs at note");

    const later = await buildCase(ledger, P1, options([v1], { at: at(30) }));
    expect(later.qualification).toMatchObject({ reproduced: 4, qualifies: true, misses: [] });
    expect(formatCase(later)).toContain(
      `Qualified by replay: reproduced all 4 generated evals (${at(20)}, by known-values)`,
    );
  });

  it("leaves a population no replay qualified as its case always read", async () => {
    const shown = await buildCase(new MemoryLedger(), P1, options([v1]));
    expect(shown).not.toHaveProperty("qualification");
  });
});
