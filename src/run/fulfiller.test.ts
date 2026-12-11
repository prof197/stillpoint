import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { canonicalJson, defineContract, hashJson, lookup } from "../contract/index.ts";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop, type StartedRun } from "../loop/index.ts";
import {
  type Attempt,
  defineFulfiller,
  type FulfillerConfig,
  type FulfillerDefinition,
  type FulfillHelpers,
  isFulfiller,
  RunAttemptError,
  run,
} from "./index.ts";

const base = {
  name: "notes_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "model-a", prompt: "Draft the note.", tools: ["find_item"] },
  fulfill: () => ({ values: {} }),
} satisfies FulfillerDefinition;

// Runtime validation exists for JavaScript callers, so these tests go around the types.
const defineLoosely = (overrides: Record<string, unknown>) =>
  defineFulfiller({ ...base, ...overrides } as unknown as FulfillerDefinition);

describe("defineFulfiller", () => {
  it("accepts a well-formed fulfiller and freezes it", () => {
    const fulfiller = defineFulfiller(base);
    expect(fulfiller.name).toBe("notes_drafter");
    expect(fulfiller.source).toBe(import.meta.url);
    expect(Object.isFrozen(fulfiller)).toBe(true);
    expect(Object.isFrozen(fulfiller.identity)).toBe(true);
  });

  it.each([
    ["a name with spaces", { name: "notes drafter" }, /lower snake case/],
    ["a name with a population key's separators", { name: "notes@2#x" }, /lower snake case/],
    ["an upper case name", { name: "NotesDrafter" }, /lower snake case/],
    ["a missing name", { name: undefined }, /lower snake case/],
    ["a version of zero", { version: 0 }, /positive integer/],
    ["a fractional version", { version: 1.5 }, /positive integer/],
    ["a version as text", { version: "1" }, /positive integer/],
    ["a missing source", { source: undefined }, /import\.meta\.url/],
    ["a source that isn't a URL", { source: "fulfiller.ts" }, /import\.meta\.url/],
    ["a fulfill that isn't a function", { fulfill: "draft" }, /function/],
    ["a config that isn't JSON", { config: { at: new Date(0) } }, /JSON/],
    ["a config holding a function", { config: { run: () => 1 } }, /JSON/],
  ])("rejects %s", (_, overrides, message) => {
    expect(() => defineLoosely(overrides)).toThrow(message);
  });

  it("keeps a frozen copy of the config, so the hash can't go stale", () => {
    const config = { model: "model-a", tools: ["find_item"] };
    const fulfiller = defineFulfiller({ ...base, config });
    config.tools.push("other");
    expect(fulfiller.config).toEqual({ model: "model-a", tools: ["find_item"] });
    expect(Object.isFrozen(fulfiller.config)).toBe(true);
    expect(Object.isFrozen((fulfiller.config as { tools: string[] }).tools)).toBe(true);
    expect(fulfiller.configHash).toBe(
      hashJson({ name: base.name, version: 1, config: { model: "model-a", tools: ["find_item"] } }),
    );
  });
});

describe("the identity", () => {
  it("is the name, the version and the hash of both with the config, and no code", () => {
    const fulfiller = defineFulfiller(base);
    expect(fulfiller.identity).toEqual({
      name: "notes_drafter",
      version: 1,
      configHash: hashJson({ name: base.name, version: base.version, config: base.config }),
    });
    expect(fulfiller.configHash).toBe(fulfiller.identity.configHash);
  });

  it("stays the same across releases", () => {
    // Pinned: a changed hash starts a new population for every run already recorded.
    expect(defineFulfiller(base).configHash).toBe(
      "ad205783672a637e809bdef841b26e9d72cd92a76596db1ed0773e750e2ab64b",
    );
  });

  it("ignores key order, the source and the function", () => {
    const reordered = defineFulfiller({
      ...base,
      source: "file:///elsewhere/fulfiller.ts",
      config: { tools: ["find_item"], prompt: "Draft the note.", model: "model-a" },
      fulfill: () => ({ values: { note: "other code, same version" } }),
    });
    expect(reordered.identity).toEqual(defineFulfiller(base).identity);
  });

  it.each([
    ["the name", { name: "notes_drafter_b" }],
    ["the version", { version: 2 }],
    ["the config", { config: { ...base.config, model: "model-b" } }],
  ])("changes with %s", (_, overrides) => {
    expect(defineFulfiller({ ...base, ...overrides }).configHash).not.toBe(
      defineFulfiller(base).configHash,
    );
  });

  it("is equal exactly when the configs are the same JSON", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
        const hashA = defineFulfiller({ ...base, config: a as FulfillerConfig }).configHash;
        const hashB = defineFulfiller({ ...base, config: b as FulfillerConfig }).configHash;
        expect(hashA === hashB).toBe(canonicalJson(a) === canonicalJson(b));
      }),
    );
  });
});

describe("isFulfiller", () => {
  it("recognizes a fulfiller made by defineFulfiller", () => {
    expect(isFulfiller(defineFulfiller(base))).toBe(true);
  });

  it("brands with the registered symbol, out of sight of keys and JSON", () => {
    const fulfiller = defineFulfiller(base);
    expect(Object.getOwnPropertySymbols(fulfiller)).toEqual([Symbol.for("stillpoint.fulfiller")]);
    expect(Object.keys(fulfiller)).not.toContain(Symbol.for("stillpoint.fulfiller"));
    expect(Object.getOwnPropertyDescriptor(fulfiller, Symbol.for("stillpoint.fulfiller"))).toEqual({
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  });

  it("recognizes nothing else, not even a copy", () => {
    const fulfiller = defineFulfiller(base);
    expect(isFulfiller({ ...fulfiller })).toBe(false);
    expect(isFulfiller(Object.assign({}, fulfiller))).toBe(false);
    expect(isFulfiller(Object.create(fulfiller))).toBe(false);
    expect(isFulfiller(JSON.parse(JSON.stringify(fulfiller)))).toBe(false);
    expect(isFulfiller(base)).toBe(false);
    expect(isFulfiller({ [Symbol("stillpoint.fulfiller")]: true })).toBe(false);
    expect(isFulfiller(null)).toBe(false);
    expect(isFulfiller("notes_drafter")).toBe(false);
  });

  it("is not a contract's brand", () => {
    expect(Object.getOwnPropertySymbols(defineFulfiller(base))).not.toContain(
      Symbol.for("stillpoint.contract"),
    );
  });
});

// A short contract, as a reader of the README would write one, and fulfillers written for it.
const Invoice = z.object({ taxCents: z.number().int(), totalCents: z.number().int() });
const Proposal = z.object({ clientId: z.string(), totalCents: z.number().int() });
const Client = z.object({ taxIncluded: z.boolean() });
const proposals: Record<string, z.input<typeof Proposal>> = {
  "prop-001": { clientId: "client-001", totalCents: 1000 },
};
const clients: Record<string, z.input<typeof Client>> = {
  "client-001": { taxIncluded: true },
};
const found = <T>(records: Record<string, T>, id: string): T => {
  const record = records[id];
  if (record === undefined) throw new Error(`No record "${id}"`);
  return record;
};

const invoice = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
  lookups: {
    proposal: lookup(z.string(), Proposal, (id) => found(proposals, id)),
    client: lookup(z.string(), Client, (id) => found(clients, id)),
  },
  fields: Invoice,
  checks: ({ flag }) => ({
    taxIncluded: flag(["taxCents"], ({ values, recorded }) =>
      recorded.client[0]?.taxIncluded && values.taxCents > 0
        ? "Tax already in proposal"
        : undefined,
    ),
  }),
});

const short = {
  name: "invoice_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "model-a" },
} as const;

function loopFor(contract = invoice) {
  const ledger = new MemoryLedger();
  let runs = 0;
  const api = createLoop({
    ledger,
    contracts: [contract],
    now: () => "2026-03-01T09:00:00Z",
    newRunId: () => `run-00${++runs}`,
  });
  return { api, ledger };
}

describe("defineFulfiller for a contract", () => {
  it("types the input, the reads, the config and the values from the contract", () => {
    const fulfiller = defineFulfiller(invoice, {
      ...short,
      async fulfill(id, helpers) {
        expectTypeOf(id).toEqualTypeOf<string>();
        expectTypeOf(helpers).toEqualTypeOf<
          FulfillHelpers<typeof invoice, { readonly model: "model-a" }>
        >();
        expectTypeOf(helpers.config.model).toEqualTypeOf<"model-a">();
        expectTypeOf(helpers.attempt).toEqualTypeOf<number>();
        expectTypeOf(helpers.previous).toEqualTypeOf<Attempt | undefined>();
        expectTypeOf(helpers.run).toEqualTypeOf<StartedRun>();
        const proposal = await helpers.read.proposal(id);
        expectTypeOf(proposal).toEqualTypeOf<{ clientId: string; totalCents: number }>();
        const client = await helpers.read.client(proposal.clientId);
        expectTypeOf(client).toEqualTypeOf<{ taxIncluded: boolean }>();
        // @ts-expect-error: the contract has no lookup named invoice
        helpers.read.invoice;
        // @ts-expect-error: the proposal lookup takes an id
        helpers.read.proposal(1);
        // @ts-expect-error: no lookup is named invoice
        helpers.lookup("invoice", id);
        return { values: { taxCents: 0, totalCents: proposal.totalCents } };
      },
    });
    expectTypeOf(fulfiller.config).toEqualTypeOf<{ readonly model: "model-a" }>();
    expectTypeOf<Parameters<typeof fulfiller.fulfill>[0]["input"]>().toEqualTypeOf<string>();
  });

  it("refuses values that aren't the contract's fields, at compile time", () => {
    defineFulfiller(invoice, {
      ...short,
      // @ts-expect-error: tax is not a field
      fulfill: () => ({ values: { tax: 1 } }),
    });
    defineFulfiller(invoice, {
      ...short,
      // @ts-expect-error: taxCents is a number
      fulfill: () => ({ values: { taxCents: "none" } }),
    });
    // Offers add up across attempts, so any of the fields may be left out.
    defineFulfiller(invoice, { ...short, fulfill: () => ({ values: { totalCents: 1000 } }) });
  });

  it("has the identity and hash of the same fulfiller written in full", () => {
    const fulfiller = defineFulfiller(invoice, { ...short, fulfill: () => ({ values: {} }) });
    const full = defineFulfiller({ ...short, fulfill: () => ({ values: {} }) });
    expect(fulfiller.identity).toEqual(full.identity);
    expect(fulfiller.source).toBe(import.meta.url);
    expect(isFulfiller(fulfiller)).toBe(true);
    expect(Object.isFrozen(fulfiller)).toBe(true);
  });

  it("refuses a contract not made by defineContract, and a definition defineFulfiller would", () => {
    const fulfill = () => ({ values: {} });
    expect(() => defineFulfiller({ ...invoice }, { ...short, fulfill })).toThrow(
      /made by defineContract/,
    );
    const loosely = (overrides: Record<string, unknown>) => () =>
      defineFulfiller(invoice, { ...short, fulfill, ...overrides } as never);
    expect(loosely({ name: "Invoice Drafter" })).toThrow(/lower snake case/);
    expect(loosely({ version: 0 })).toThrow(/positive integer/);
    expect(loosely({ source: "fulfiller.ts" })).toThrow(/import\.meta\.url/);
    expect(loosely({ config: { at: new Date(0) } })).toThrow(/JSON/);
    expect(loosely({ fulfill: "draft" })).toThrow(/function/);
  });

  it("fills a run through run, reading each lookup as a recorded source", async () => {
    const { api, ledger } = loopFor();
    const seen: unknown[] = [];
    const fulfiller = defineFulfiller(invoice, {
      ...short,
      async fulfill(id, { read, config, attempt, previous, run: started }) {
        seen.push({ config, attempt, previous, runId: started.runId });
        const proposal = await read.proposal(id);
        const client = await read.client(proposal.clientId);
        seen.push(proposal, client);
        return {
          values: { taxCents: 0, totalCents: proposal.totalCents },
          citations: { taxCents: [{ source: "client-1" }], totalCents: [{ source: "proposal-1" }] },
        };
      },
    });

    const outcome = await run(invoice, "prop-001", fulfiller, { api });
    expect(outcome.submit.result).toBe("review");
    expect(seen).toEqual([
      { config: { model: "model-a" }, attempt: 1, previous: undefined, runId: "run-001" },
      { clientId: "client-001", totalCents: 1000 },
      { taxIncluded: true },
    ]);
    expect(outcome.attempts[0]?.offer).toEqual({
      values: { taxCents: 0, totalCents: 1000 },
      citations: { taxCents: [{ source: "client-1" }], totalCents: [{ source: "proposal-1" }] },
      supplied: [],
    });
    expect(outcome.attempts[0]?.offerResult.findings).toEqual([]);
    const events = await ledger.events(outcome.runId);
    expect(
      events.flatMap((event) =>
        event.type === "lookup_called" ? [[event.lookup, event.args, event.result]] : [],
      ),
    ).toEqual([
      ["proposal", "prop-001", expect.objectContaining({ ok: true, sourceId: "proposal-1" })],
      ["client", "client-001", expect.objectContaining({ ok: true, sourceId: "client-1" })],
    ]);
  });

  it("gives each attempt after the first the one before it", async () => {
    const { api } = loopFor(
      defineContract({
        ...invoice,
        checks: ({ blocker }) => ({
          positive: blocker(["totalCents"], ({ values }) =>
            values.totalCents > 0 ? undefined : "Bill something",
          ),
        }),
      }),
    );
    const previous: (Attempt | undefined)[] = [];
    const fulfiller = defineFulfiller(invoice, {
      ...short,
      fulfill: (_, helpers) => {
        previous.push(helpers.previous);
        return { values: { taxCents: 0, totalCents: helpers.attempt === 1 ? 0 : 1000 } };
      },
    });
    const outcome = await run(invoice, "prop-001", fulfiller, { api });
    expect(outcome.attempts.map((attempt) => attempt.submit.result)).toEqual(["blocked", "review"]);
    expect(previous).toEqual([undefined, outcome.attempts[0]]);
  });

  it("ends the attempt on a lookup that fails, leaving the run open", async () => {
    const { api } = loopFor();
    const fulfiller = defineFulfiller(invoice, {
      ...short,
      async fulfill(id, { read }) {
        await read.proposal(`${id}-missing`);
        return { values: {} };
      },
    });
    const error = await run(invoice, "prop-001", fulfiller, { api }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunAttemptError);
    expect((error as Error).message).toMatch(
      /Lookup "proposal" failed: No record "prop-001-missing"/,
    );
    expect((await api.getRun("run-001")).status).toBe("open");
  });

  it("fills runs of its own contract and version only", async () => {
    const fulfiller = defineFulfiller(invoice, { ...short, fulfill: () => ({ values: {} }) });
    const next = defineContract({ ...invoice, version: 2 });
    const { api } = loopFor(next);
    await expect(run(next, "prop-001", fulfiller, { api })).rejects.toThrow(
      /fills toy_invoice version 1, not toy_invoice version 2/,
    );
  });
});

describe("cite", () => {
  // The model call a fulfiller makes, scripted: it answers with the values it was given.
  const llm = {
    parse: async <S extends z.ZodType>(schema: S, answer: unknown): Promise<z.output<S>> =>
      schema.parse(answer),
  };

  /** The README's fulfiller, with the model's answer scripted. */
  const drafter = (taxCents: number) =>
    defineFulfiller(invoice, {
      ...short,
      async fulfill(id, { read }) {
        const proposal = await read.proposal(id);
        const client = await read.client(proposal.clientId);
        const drafted = await llm.parse(Invoice, { taxCents, totalCents: proposal.totalCents });
        return { values: drafted, cite: { taxCents: client, totalCents: proposal } };
      },
    });

  it("cites each value by the read it came from, and the checks see it", async () => {
    const { api } = loopFor();
    const clean = await run(invoice, "prop-001", drafter(0), { api });
    expect(clean.attempts[0]?.offer.citations).toEqual({
      taxCents: [{ source: "client-1" }],
      totalCents: [{ source: "proposal-1" }],
    });
    // Every derived value is cited, so nothing stands at review but the rung.
    expect(clean.attempts[0]?.offerResult.findings).toEqual([]);

    const taxed = await run(invoice, "prop-001", drafter(80), { api });
    expect(taxed.attempts[0]?.offerResult.findings).toEqual([
      expect.objectContaining({
        checkId: "taxIncluded",
        severity: "flag",
        path: ["taxCents"],
        message: "Tax already in proposal",
      }),
    ]);
  });

  it("ends the attempt on a value read didn't return, naming its field", async () => {
    const { api } = loopFor();
    const fulfiller = defineFulfiller(invoice, {
      ...short,
      async fulfill(id, { read }) {
        const proposal = await read.proposal(id);
        return { values: { totalCents: 1000 }, cite: { totalCents: { ...proposal } } };
      },
    });
    const error = await run(invoice, "prop-001", fulfiller, { api }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RunAttemptError);
    expect((error as Error).message).toMatch(/cite\.totalCents isn't a result read returned/);
  });

  it("types its keys by the fields and its values as results", () => {
    defineFulfiller(invoice, {
      ...short,
      // @ts-expect-error: tax is not a field
      fulfill: () => ({ values: {}, cite: { tax: {} } }),
    });
    defineFulfiller(invoice, {
      ...short,
      // @ts-expect-error: a number can't be told from an equal one, so it can't be cited by value
      fulfill: () => ({ values: {}, cite: { taxCents: 80 } }),
    });
  });
});
