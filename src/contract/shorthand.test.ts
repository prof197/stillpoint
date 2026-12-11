import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  createCheckContext,
  defineContract,
  derived,
  extracted,
  type LeafField,
  lookup,
} from "./index.ts";

const Invoice = z.object({
  clientName: z.string().describe("The client, as the proposal names it."),
  taxCents: z.number().int(),
  totalCents: z.number().int(),
});
const Proposal = z.object({ clientId: z.string(), clientName: z.string(), totalCents: z.number() });
const Client = z.object({ taxIncluded: z.boolean() });
const ProposalId = z.string();
const ClientId = z.string();

const proposals = new Map([
  ["prop-001", { clientId: "client-001", clientName: "Client One", totalCents: 1000 }],
]);

const invoice = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
  lookups: {
    proposal: lookup(ProposalId, Proposal, (id) => {
      const found = proposals.get(id);
      if (found === undefined) throw new Error(`No proposal "${id}"`);
      return found;
    }),
    client: lookup(ClientId, Client, () => ({ taxIncluded: true }), "One client's billing terms."),
  },
  fields: Invoice,
  extracted: ["clientName"],
  checks: ({ flag, blocker }) => ({
    taxIncluded: flag(["taxCents"], ({ values, recorded }) => {
      if (recorded.client[0]?.taxIncluded && values.taxCents > 0) return "Tax already in proposal";
      return undefined;
    }),
    totalIsProposal: blocker(["totalCents"], ({ values, recorded, input }) =>
      recorded.proposal.some((p) => p.totalCents === values.totalCents)
        ? undefined
        : { path: "totalCents", message: `Bill ${input}'s total` },
    ),
  }),
});

describe("short contract types", () => {
  it("types fields from the object, derived unless named extracted", () => {
    expectTypeOf(invoice.fields.clientName).toEqualTypeOf<
      LeafField<"extracted", (typeof Invoice)["shape"]["clientName"]>
    >();
    expectTypeOf(invoice.fields.taxCents.kind).toEqualTypeOf<"derived">();
  });

  it("names each lookup by its key", () => {
    expectTypeOf<(typeof invoice.lookups)[number]["name"]>().toEqualTypeOf<"proposal" | "client">();
  });

  it("types each check's values, recorded results and input", () => {
    defineContract({
      ...invoice,
      checks: ({ flag }) => ({
        typed: flag(["taxCents"], (context) => {
          expectTypeOf(context.values.taxCents).toEqualTypeOf<number>();
          expectTypeOf(context.values.clientName).toEqualTypeOf<string>();
          expectTypeOf(context.recorded.client).toEqualTypeOf<
            readonly { taxIncluded: boolean }[]
          >();
          expectTypeOf(context.input).toEqualTypeOf<string>();
          return undefined;
        }),
      }),
    });
  });

  it("refuses unknown names at compile time", () => {
    expect(() =>
      defineContract({
        name: "toy",
        version: 1,
        source: import.meta.url,
        description: "Toy.",
        input: z.string(),
        fields: Invoice,
        // @ts-expect-error: "tax" is not a key of the fields
        extracted: ["tax"],
        checks: {},
      }),
    ).toThrow(/isn't a key of its fields/);
    const coversTypo = () =>
      defineContract({
        name: "toy",
        version: 1,
        source: import.meta.url,
        description: "Toy.",
        input: z.string(),
        lookups: { client: lookup(z.string(), Client, () => ({ taxIncluded: false })) },
        fields: Invoice,
        checks: ({ flag }) => ({
          // @ts-expect-error: "tax" is not a field
          tax: flag(["tax"], () => undefined),
        }),
      });
    expect(coversTypo).toThrow(/covers "tax", which is not a field/);
    defineContract({
      name: "toy",
      version: 1,
      source: import.meta.url,
      description: "Toy.",
      input: z.string(),
      lookups: { client: lookup(z.string(), Client, () => ({ taxIncluded: false })) },
      fields: Invoice,
      checks: ({ flag }) => ({
        reads: flag(["taxCents"], ({ recorded }) => {
          // @ts-expect-error: no lookup named proposal
          recorded.proposal;
          return undefined;
        }),
      }),
    });
  });
});

describe("short contracts written out", () => {
  it("writes fields, lookups and checks out in full, in declaration order", () => {
    expect(Object.keys(invoice.fields)).toEqual(["clientName", "taxCents", "totalCents"]);
    expect(invoice.fields.clientName.kind).toBe("extracted");
    expect(invoice.fields.taxCents.kind).toBe("derived");
    expect(invoice.fields.clientName.schema.description).toBe(
      "The client, as the proposal names it.",
    );
    expect(invoice.lookups.map((l) => [l.name, l.description])).toEqual([
      ["proposal", "proposal"],
      ["client", "One client's billing terms."],
    ]);
    expect(invoice.checks.map((c) => [c.id, c.severity, c.covers])).toEqual([
      ["taxIncluded", "flag", ["taxCents"]],
      ["totalIsProposal", "blocker", ["totalCents"]],
    ]);
  });

  it("matches the same contract written in full", () => {
    const full = defineContract({
      name: "toy_invoice",
      version: 1,
      source: import.meta.url,
      description: "An invoice for one proposal.",
      input: z.string(),
      lookups: [
        lookup({
          name: "proposal",
          description: "proposal",
          input: ProposalId,
          output: Proposal,
          run: () => ({ clientId: "", clientName: "", totalCents: 0 }),
        }),
        lookup({
          name: "client",
          description: "One client's billing terms.",
          input: ClientId,
          output: Client,
          run: () => ({ taxIncluded: true }),
        }),
      ],
      fields: {
        clientName: extracted(Invoice.shape.clientName),
        taxCents: derived(Invoice.shape.taxCents),
        totalCents: derived(Invoice.shape.totalCents),
      },
      checks: [],
    });
    expect(invoice.fields).toEqual(full.fields);
    expect(invoice.lookups.map(({ run: _, ...rest }) => rest)).toEqual(
      full.lookups.map(({ run: _, ...rest }) => rest),
    );
  });

  it("turns a message into one finding at every covered field, and nothing into none", () => {
    const sources = [
      {
        id: "s1",
        kind: "lookup",
        lookup: "client",
        args: "client-001",
        content: { taxIncluded: true },
      },
      {
        id: "s2",
        kind: "lookup",
        lookup: "proposal",
        args: "prop-001",
        content: proposals.get("prop-001"),
      },
    ] as const;
    const context = createCheckContext(invoice, {
      input: "prop-001",
      startedAt: "2026-03-01T09:00:00Z",
      sources,
    });
    const [taxIncluded, totalIsProposal] = invoice.checks;
    const values = { clientName: "Client One", taxCents: 80, totalCents: 1000 };
    expect(taxIncluded?.run(values, context)).toEqual([
      { path: ["taxCents"], message: "Tax already in proposal" },
    ]);
    expect(taxIncluded?.run({ ...values, taxCents: 0 }, context)).toEqual([]);
    expect(totalIsProposal?.run({ ...values, totalCents: 1080 }, context)).toEqual([
      { path: "totalCents", message: "Bill prop-001's total" },
    ]);
  });

  it("reads only a run's recorded results, and refuses a lookup the contract lacks", () => {
    const context = createCheckContext(invoice, {
      input: "prop-001",
      startedAt: "2026-03-01T09:00:00Z",
      sources: [],
    });
    const values = { clientName: "Client One", taxCents: 80, totalCents: 1000 };
    expect(invoice.checks[0]?.run(values, context)).toEqual([]);
    const reads = defineContract({
      ...invoice,
      checks: ({ flag }) => ({
        reads: flag(["taxCents"], ({ recorded }) =>
          String((recorded as Record<string, unknown>).invoice),
        ),
      }),
    });
    expect(() => reads.checks[0]?.run(values, context)).toThrow(/no lookup named "invoice"/);
  });

  it("takes an object of checks without ids, typed by the contract", () => {
    const listed = defineContract({
      ...invoice,
      checks: {
        noTax: {
          severity: "info",
          covers: ["taxCents"],
          run: (values) => (values.taxCents === 0 ? [{ path: "taxCents", message: "No tax" }] : []),
        },
      },
    });
    expect(listed.checks.map((check) => check.id)).toEqual(["noTax"]);
  });

  it.each([
    ["an extracted key the object lacks", { extracted: ["tax"] }, /isn't a key/],
    ["an extracted key named twice", { extracted: ["clientName", "clientName"] }, /named twice/],
    [
      "extracted beside fields given in full",
      { fields: { a: derived(z.string()) }, extracted: ["a"] },
      /only fields given as a z.object/,
    ],
    [
      "a lookup whose name differs from its key",
      {
        lookups: {
          client: lookup({
            name: "other",
            description: "x",
            input: z.string(),
            output: Client,
            run: () => ({ taxIncluded: true }),
          }),
        },
      },
      /its key names it/,
    ],
    [
      "a check id that isn't camel or snake case",
      { checks: { "Tax-Included": { severity: "flag", covers: ["taxCents"], run: () => [] } } },
      /lower camel or snake case/,
    ],
    [
      "a check whose id differs from its key",
      { checks: { tax: { id: "other", severity: "flag", covers: ["taxCents"], run: () => [] } } },
      /its key is its id/,
    ],
    [
      "a lookup key that isn't camel or snake case",
      { lookups: { "get-client": lookup(z.string(), Client, () => ({ taxIncluded: true })) } },
      /lower camel or snake case/,
    ],
  ])("rejects %s", (_name, overrides, message) => {
    expect(() =>
      defineContract({
        ...invoice,
        fields: Invoice,
        checks: [],
        ...overrides,
      } as unknown as Parameters<typeof defineContract>[0]),
    ).toThrow(message);
  });

  it("refuses a lookup without its result's schema or a function to answer it", () => {
    // @ts-expect-error: no result schema
    expect(() => lookup(z.string())).toThrow(/result must be a Zod schema/);
    // @ts-expect-error: no function
    expect(() => lookup(z.string(), Client)).toThrow(/function to answer/);
  });
});
