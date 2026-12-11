import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, lookup } from "../contract/index.ts";
import type { LookupCallResult } from "../loop/index.ts";
import { citationsFrom, readersFor } from "./read.ts";

const Proposal = z.object({
  clientId: z.string(),
  totalCents: z.number().int(),
  lines: z.array(z.object({ cents: z.number().int() })).default([]),
});

const contract = defineContract({
  name: "toy_invoice",
  version: 1,
  source: import.meta.url,
  description: "An invoice for one proposal.",
  input: z.string(),
  lookups: {
    proposal: lookup(z.string(), Proposal, () => ({ clientId: "client-001", totalCents: 1000 })),
    clientName: lookup(z.string(), z.string(), () => "Client One"),
    history: lookup(z.string(), z.array(z.object({ cents: z.number() })), () => []),
  },
  fields: z.object({ clientName: z.string(), totalCents: z.number().int() }),
  checks: {},
});

/** A run's lookups as the loop answers them: each call recorded, numbered per lookup. */
function recording() {
  const calls: [string, unknown][] = [];
  const counts = new Map<string, number>();
  const answers: Record<string, unknown> = {
    proposal: { clientId: "client-001", totalCents: 1000, lines: [{ cents: 1000 }] },
    clientName: "Client One",
    history: [{ cents: 500 }],
  };
  const call = async (name: string, args: unknown): Promise<LookupCallResult> => {
    calls.push([name, args]);
    const n = (counts.get(name) ?? 0) + 1;
    counts.set(name, n);
    return { sourceId: `${name}-${n}`, result: structuredClone(answers[name]) as never };
  };
  return { calls, call };
}

describe("read", () => {
  it("calls each lookup by name and returns its result as its output schema parses it", async () => {
    const defaulted = readersFor(contract, "run-001", async () => ({
      sourceId: "proposal-1",
      result: { clientId: "client-001", totalCents: 1000 },
    }));
    expect((await defaulted.proposal("prop-001")).lines).toEqual([]);
    const { calls, call } = recording();
    const read = readersFor(contract, "run-001", call);
    expect(Object.keys(read)).toEqual(["proposal", "clientName", "history"]);
    expect(await read.proposal("prop-001")).toEqual({
      clientId: "client-001",
      totalCents: 1000,
      lines: [{ cents: 1000 }],
    });
    expect(await read.clientName("client-001")).toBe("Client One");
    expect(calls).toEqual([
      ["proposal", "prop-001"],
      ["clientName", "client-001"],
    ]);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it("throws what the lookup throws", async () => {
    const read = readersFor(contract, "run-001", () =>
      Promise.reject(new Error('Lookup "proposal" failed: No proposal "prop-404"')),
    );
    await expect(read.proposal("prop-404")).rejects.toThrow(/No proposal "prop-404"/);
  });
});

describe("cite", () => {
  it("cites each whole result by the source it was read from", async () => {
    const { call } = recording();
    const read = readersFor(contract, "run-001", call);
    const first = await read.proposal("prop-001");
    const second = await read.proposal("prop-002");
    expect(
      citationsFrom(contract, "run-001", { totalCents: first, clientName: [first, second] }, {}),
    ).toEqual({
      totalCents: [{ source: "proposal-1" }],
      clientName: [{ source: "proposal-1" }, { source: "proposal-2" }],
    });
  });

  it("cites a result that is a list whole, and a list of such results one by one", async () => {
    const { call } = recording();
    const read = readersFor(contract, "run-001", call);
    const a = await read.history("client-001");
    const b = await read.history("client-002");
    expect(citationsFrom(contract, "run-001", { totalCents: a }, undefined)).toEqual({
      totalCents: [{ source: "history-1" }],
    });
    expect(citationsFrom(contract, "run-001", { totalCents: [a, b] }, undefined)).toEqual({
      totalCents: [{ source: "history-1" }, { source: "history-2" }],
    });
  });

  it("adds up with citations by source id, field by field, citing a source once", async () => {
    const { call } = recording();
    const read = readersFor(contract, "run-001", call);
    const proposal = await read.proposal("prop-001");
    expect(
      citationsFrom(
        contract,
        "run-001",
        { totalCents: proposal },
        {
          totalCents: [{ source: "proposal-1" }, { source: "proposal-1", at: "totalCents" }],
          clientName: [{ source: "clientName-1" }],
        },
      ),
    ).toEqual({
      totalCents: [{ source: "proposal-1" }, { source: "proposal-1", at: "totalCents" }],
      clientName: [{ source: "clientName-1" }],
    });
    expect(citationsFrom(contract, "run-001", undefined, undefined)).toEqual({});
  });

  it("refuses a part of a result, or an equal copy, pointing at citations", async () => {
    const { call } = recording();
    const read = readersFor(contract, "run-001", call);
    const proposal = await read.proposal("prop-001");
    const refusal =
      /^cite\.totalCents isn't a result read returned in this run; .* through citations/;
    expect(() =>
      citationsFrom(contract, "run-001", { totalCents: proposal.lines }, undefined),
    ).toThrow(refusal);
    expect(() =>
      citationsFrom(contract, "run-001", { totalCents: proposal.lines[0] ?? {} }, undefined),
    ).toThrow(refusal);
    expect(() => citationsFrom(contract, "run-001", { totalCents: [] }, undefined)).toThrow(
      refusal,
    );
    expect(() =>
      citationsFrom(contract, "run-001", { totalCents: { ...proposal } }, undefined),
    ).toThrow(refusal);
    expect(() =>
      citationsFrom(contract, "run-001", { totalCents: [proposal, { ...proposal }] }, undefined),
    ).toThrow(refusal);
  });

  it("refuses a text or number, which can't be told from an equal one", async () => {
    const { call } = recording();
    const read = readersFor(contract, "run-001", call);
    const name = await read.clientName("client-001");
    expect(() => citationsFrom(contract, "run-001", { clientName: name as never }, {})).toThrow(
      /^cite\.clientName is a string, which can't be traced to the read that returned it; cite it through citations/,
    );
    expect(() => citationsFrom(contract, "run-001", { totalCents: [1000] as never }, {})).toThrow(
      /^cite\.totalCents is a number/,
    );
    expect(() => citationsFrom(contract, "run-001", { totalCents: null as never }, {})).toThrow(
      /^cite\.totalCents is null/,
    );
  });

  it("refuses a result another run read, whose source this run never recorded", async () => {
    const { call } = recording();
    const other = await readersFor(contract, "run-002", call).proposal("prop-001");
    expect(() => citationsFrom(contract, "run-001", { totalCents: other }, {})).toThrow(
      /isn't a result read returned in this run/,
    );
  });

  it("refuses a field the contract doesn't have", async () => {
    const { call } = recording();
    const proposal = await readersFor(contract, "run-001", call).proposal("prop-001");
    expect(() => citationsFrom(contract, "run-001", { total: proposal } as never, {})).toThrow(
      `cite names "total", which isn't a field of toy_invoice`,
    );
  });
});
