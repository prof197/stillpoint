import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeDefaultLedger,
  createLoop,
  defineContract,
  defineFulfiller,
  type Ledger,
  lookup,
  MemoryLedger,
  run,
  type StoredEvent,
} from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

// The README's invoice step, end to end: a short contract and a short fulfiller, filled through
// run, with a scripted stand-in for the model call and synthetic records.

const Proposal = z.object({ clientId: z.string(), totalCents: z.number().int() });
const Client = z.object({ taxIncluded: z.boolean() });

const proposals: Record<string, z.input<typeof Proposal>> = {
  "prop-001": { clientId: "client-001", totalCents: 10_000 },
  "prop-002": { clientId: "client-002", totalCents: 20_000 },
};
const clients: Record<string, z.input<typeof Client>> = {
  "client-001": { taxIncluded: true },
  "client-002": { taxIncluded: false },
};
const find = <T>(records: Record<string, T>, id: string): T => {
  const record = records[id];
  if (record === undefined) throw new Error(`No record "${id}"`);
  return record;
};

/** The user's own model call, scripted: it answers in turn, and keeps what it was shown. */
const llm = {
  answers: [] as unknown[],
  shown: [] as unknown[],
  async parse<S extends z.ZodType>(schema: S, context: unknown): Promise<z.output<S>> {
    this.shown.push(context);
    if (this.answers.length === 0) throw new Error("The scripted model has no answer left");
    return schema.parse(this.answers.shift());
  },
};

// The code as the README shows it, with the parts it elides filled in.
const Invoice = z.object({ taxCents: z.number().int(), totalCents: z.number().int() });
const contract = defineContract({
  name: "invoice_step",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
  lookups: {
    proposal: lookup(z.string(), Proposal, (id) => find(proposals, id), "One proposal by id."),
    client: lookup(z.string(), Client, (id) => find(clients, id), "One client's billing terms."),
  },
  fields: Invoice,
  checks: ({ flag }) => ({
    taxIncluded: flag(["taxCents"], ({ values, recorded }) => {
      if (recorded.client[0]?.taxIncluded && values.taxCents > 0) return "Tax already in proposal";
      return undefined;
    }),
  }),
});
const fulfiller = defineFulfiller(contract, {
  name: "invoice_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "model-a", prompt: "Draft the invoice." },
  async fulfill(id, { read }) {
    const proposal = await read.proposal(id);
    const client = await read.client(proposal.clientId);
    const invoice = await llm.parse(Invoice, { proposal, client });
    return { values: invoice, cite: { taxCents: client, totalCents: proposal } };
  },
});

function loop() {
  const ledger = new MemoryLedger();
  let runs = 0;
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => `run-00${++runs}`,
  });
  return { ledger, api };
}

/** What a run recorded: its lookups, and each offer's values and citations. */
async function recorded(ledger: Ledger, runId: string) {
  const events: readonly StoredEvent[] = await ledger.events(runId);
  return events.flatMap((event): Record<string, unknown>[] => {
    if (event.type === "lookup_called") {
      return [{ lookup: event.lookup, args: event.args, result: event.result }];
    }
    if (event.type === "offer_made") {
      return [{ values: event.sent.values, citations: event.sent.citations }];
    }
    return [];
  });
}

afterEach(() => {
  llm.answers = [];
  llm.shown = [];
});

describe("the README's invoice step", () => {
  it("is recorded with each value cited by the read it came from", async () => {
    const { ledger, api } = loop();
    llm.answers = [{ taxCents: 1_600, totalCents: 20_000 }];
    const outcome = await run(contract, "prop-002", fulfiller, { api });

    expect(llm.shown).toEqual([
      {
        proposal: { clientId: "client-002", totalCents: 20_000 },
        client: { taxIncluded: false },
      },
    ]);
    expect(await recorded(ledger, outcome.runId)).toEqual([
      {
        lookup: "proposal",
        args: "prop-002",
        result: expect.objectContaining({ ok: true, sourceId: "proposal-1" }),
      },
      {
        lookup: "client",
        args: "client-002",
        result: expect.objectContaining({ ok: true, sourceId: "client-1" }),
      },
      {
        values: { taxCents: 1_600, totalCents: 20_000 },
        citations: { taxCents: [{ source: "client-1" }], totalCents: [{ source: "proposal-1" }] },
      },
    ]);
    // Cited and unflagged, so only the new population's rung sends it to a person.
    expect(outcome.attempts[0]?.offerResult.findings).toEqual([]);
    expect(outcome.submit.result).toBe("review");
    expect(outcome.submit.reasons.map((reason) => reason.kind)).toEqual(["assist"]);

    const settled = await api.approve(outcome.runId, {
      by: "reviewer-one",
      offerSeq: outcome.attempts[0]?.offerResult.offerSeq ?? 0,
    });
    expect(settled).toMatchObject({
      status: "settled",
      values: { taxCents: 1_600, totalCents: 20_000 },
    });
  });

  it("flags tax when the client's proposal already includes it", async () => {
    const { api } = loop();
    llm.answers = [
      { taxCents: 800, totalCents: 10_000 },
      { taxCents: 0, totalCents: 10_000 },
    ];
    const taxed = await run(contract, "prop-001", fulfiller, { api });
    expect(taxed.attempts[0]?.offerResult.findings).toEqual([
      {
        checkId: "taxIncluded",
        checkKind: "contract",
        severity: "flag",
        path: ["taxCents"],
        message: "Tax already in proposal",
      },
    ]);
    expect(taxed.submit.reasons.map((reason) => reason.kind)).toContain("flag");

    const untaxed = await run(contract, "prop-001", fulfiller, { api });
    expect(untaxed.attempts[0]?.offerResult.findings).toEqual([]);
  });
});

describe("the README's invoice step with no api", () => {
  const home = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-shorthand-"));
  afterAll(async () => {
    await closeDefaultLedger();
    process.chdir(home);
    rmSync(dir, { recursive: true, force: true });
  });

  it("records to stillpoint.db in the working directory", async () => {
    process.chdir(dir);
    llm.answers = [{ taxCents: 800, totalCents: 10_000 }];
    const outcome = await run(contract, "prop-001", fulfiller);
    expect(outcome.attempts[0]?.offerResult.findings.map((f) => f.checkId)).toEqual([
      "taxIncluded",
    ]);
    await closeDefaultLedger();
    process.chdir(home);

    const ledger = SqliteLedger.open(join(dir, "stillpoint.db"));
    try {
      expect(await ledger.runs()).toEqual([
        expect.objectContaining({
          runId: outcome.runId,
          contract: { name: "invoice_step", version: 1 },
          fulfiller: fulfiller.identity,
        }),
      ]);
      expect((await recorded(ledger, outcome.runId)).at(-1)).toEqual({
        values: { taxCents: 800, totalCents: 10_000 },
        citations: { taxCents: [{ source: "client-1" }], totalCents: [{ source: "proposal-1" }] },
      });
    } finally {
      ledger.close();
    }
  });
});
