import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { MemoryLedger, type StoredEvent } from "../ledger/index.ts";
import { agentViewHash } from "../schema/index.ts";
import { createLoop } from "./loop.ts";

// One contract written short and in full: the short form is only a way of writing it, so the
// two must be the same contract to everything that reads one.

const Invoice = z.object({
  clientName: z.string().describe("The client, as the proposal names it."),
  taxCents: z.number().int().describe("Tax to add, in cents."),
  totalCents: z.number().int(),
});
const ProposalId = z.string().describe("The proposal's id.");
const Proposal = z.object({ clientName: z.string(), totalCents: z.number().int() });
const proposals: Record<string, z.output<typeof Proposal>> = {
  "prop-001": { clientName: "Client One", totalCents: 1000 },
};
const readProposal = (id: string) => {
  const found = proposals[id];
  if (found === undefined) throw new Error(`No proposal "${id}"`);
  return found;
};

const common = {
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
} as const;

const short = defineContract({
  ...common,
  lookups: { proposal: lookup(ProposalId, Proposal, readProposal, "One proposal by id.") },
  fields: Invoice,
  extracted: ["clientName"],
  checks: ({ flag, blocker }) => ({
    noTax: flag(["taxCents"], ({ values }) =>
      values.taxCents > 0 ? "Tax isn't billed" : undefined,
    ),
    totalIsProposal: blocker(["totalCents"], ({ values, recorded }) =>
      recorded.proposal.some((p) => p.totalCents === values.totalCents)
        ? undefined
        : "Bill the proposal's total",
    ),
  }),
});

const full = defineContract({
  ...common,
  lookups: [
    lookup({
      name: "proposal",
      description: "One proposal by id.",
      input: ProposalId,
      output: Proposal,
      run: readProposal,
    }),
  ],
  fields: {
    clientName: extracted(Invoice.shape.clientName),
    taxCents: derived(Invoice.shape.taxCents),
    totalCents: derived(Invoice.shape.totalCents),
  },
  checks: [
    {
      id: "noTax",
      severity: "flag",
      covers: ["taxCents"],
      run: (values) =>
        values.taxCents > 0 ? [{ path: ["taxCents"], message: "Tax isn't billed" }] : [],
    },
    {
      id: "totalIsProposal",
      severity: "blocker",
      covers: ["totalCents"],
      run: (values, context) =>
        context.recorded("proposal").some((call) => call.result.totalCents === values.totalCents)
          ? []
          : [{ path: ["totalCents"], message: "Bill the proposal's total" }],
    },
  ],
});

/** The same agent's run on a contract: a lookup, a wrong offer, a right one, and a submit. */
async function fill(contract: typeof short | typeof full): Promise<readonly StoredEvent[]> {
  const ledger = new MemoryLedger();
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => "run-001",
  });
  const { runId } = await api.startRun("toy_invoice", "prop-001", {
    client: { name: "toy-client", version: "1.0.0" },
  });
  const { sourceId } = await api.lookup(runId, "proposal", "prop-001");
  const cite = [{ source: sourceId }];
  await api.offer(runId, {
    values: { clientName: "Client One", taxCents: 80, totalCents: 1080 },
    citations: {
      clientName: [{ source: sourceId, at: "clientName" }],
      taxCents: cite,
      totalCents: cite,
    },
  });
  await api.offer(runId, { values: { totalCents: 1000 }, citations: { totalCents: cite } });
  await api.submit(runId, "complete");
  return ledger.events(runId);
}

describe("a contract written short", () => {
  it("shows agents the same contract as when written in full", () => {
    expect(agentViewHash(short)).toBe(agentViewHash(full));
  });

  it("records the same run, findings and population as when written in full", async () => {
    const [shortEvents, fullEvents] = await Promise.all([fill(short), fill(full)]);
    expect(shortEvents).toEqual(fullEvents);
    const findings = shortEvents.flatMap((event) =>
      event.type === "offer_made"
        ? event.validation.findings.map((f) => `${f.checkId}@${f.path.join(",")}`)
        : [],
    );
    expect(findings).toEqual(["noTax@taxCents", "totalIsProposal@totalCents", "noTax@taxCents"]);
  });
});
