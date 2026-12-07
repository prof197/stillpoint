import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type AnyContract,
  type Check,
  defineContract,
  derived,
  extracted,
  lookup,
  type RunContext,
} from "../contract/index.ts";
import { contractChecks } from "./contract-checks.ts";

const getJob = lookup({
  name: "get_job",
  description: "One job by id.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ budget: z.number() }),
  run: () => ({ budget: 500 }),
});

const fields = {
  total: derived(z.number()),
  dueDate: derived(z.iso.date()),
  customer: extracted(z.string()),
};
type ToyFields = typeof fields;
type ToyCheck = Check<ToyFields, { jobId: string }, readonly [typeof getJob]>;

const toy = (checks: readonly ToyCheck[]): AnyContract =>
  defineContract({
    name: "toy_job",
    version: 1,
    source: import.meta.url,
    description: "A job quote.",
    input: z.object({ jobId: z.string() }),
    lookups: [getJob],
    fields,
    checks,
  });

const run: RunContext = {
  input: { jobId: "job-001" },
  startedAt: "2026-03-01T09:00:00Z",
  sources: [
    {
      id: "s1",
      kind: "lookup",
      lookup: "get_job",
      args: { jobId: "job-001" },
      content: { budget: 500 },
    },
  ],
};

const values = { total: 600, dueDate: "2026-02-20", customer: "Customer 1" };

const fires = (
  id: string,
  severity: "blocker" | "flag" | "info",
  covers: readonly (keyof ToyFields)[] = ["total"],
): ToyCheck =>
  ({
    id,
    severity,
    covers,
    run: () => [{ path: covers[0] ?? "total", message: `${id} fired` }],
  }) as ToyCheck;

const quiet = (id: string): ToyCheck => ({
  id,
  severity: "blocker",
  covers: ["total"],
  run: () => [],
});

const ids = (contract: AnyContract) => contractChecks(contract, values, run).map((f) => f.checkId);

describe("contract checks", () => {
  it("run in written order over the values and the run's check context", () => {
    const withinBudget: ToyCheck = {
      id: "within_budget",
      severity: "blocker",
      covers: ["total"],
      run: (v, ctx) =>
        ctx
          .recorded("get_job")
          .filter(({ result }) => v.total > result.budget)
          .map(({ result }) => ({ path: "total", message: `Over the budget of ${result.budget}` })),
    };
    const dueAfterStart: ToyCheck = {
      id: "due_after_start",
      severity: "flag",
      covers: ["dueDate"],
      run: (v, ctx) =>
        v.dueDate > ctx.startedAt.slice(0, 10)
          ? []
          : [{ path: "dueDate", message: "Already past" }],
    };
    expect(contractChecks(toy([dueAfterStart, withinBudget]), values, run)).toEqual([
      {
        checkId: "due_after_start",
        checkKind: "contract",
        severity: "flag",
        path: ["dueDate"],
        message: "Already past",
      },
      {
        checkId: "within_budget",
        checkKind: "contract",
        severity: "blocker",
        path: ["total"],
        message: "Over the budget of 500",
      },
    ]);
  });

  it("give each finding its check's severity and every path it names", () => {
    const both: ToyCheck = {
      id: "both",
      severity: "info",
      covers: ["total", "customer"],
      run: () => [
        { path: ["total", "customer"], message: "Two places" },
        { path: "customer.name", message: "Inside a field" },
      ],
    };
    expect(contractChecks(toy([both]), values, run)).toEqual([
      expect.objectContaining({ severity: "info", path: ["total", "customer"] }),
      expect.objectContaining({ severity: "info", path: ["customer.name"] }),
    ]);
  });

  it("replace a finding outside the check's covers with a blocker at its covers", () => {
    const stray: ToyCheck = {
      id: "stray",
      severity: "flag",
      covers: ["total", "dueDate"],
      run: () => [
        { path: "total", message: "Fine" },
        { path: ["total", "customer.name"], message: "Strays" },
        { path: [], message: "Nowhere" },
      ],
    };
    const findings = contractChecks(toy([stray]), values, run);
    expect(findings).toEqual([
      expect.objectContaining({ checkId: "stray", severity: "flag", path: ["total"] }),
      expect.objectContaining({
        checkId: "stray",
        severity: "blocker",
        path: ["total", "dueDate"],
      }),
      expect.objectContaining({
        checkId: "stray",
        severity: "blocker",
        path: ["total", "dueDate"],
      }),
    ]);
    expect(findings[1]?.message).toMatch(/"customer\.name", outside the fields it covers/);
    expect(findings[2]?.message).toMatch(/no path/);
  });

  it("turn a check that throws into one blocker at its covers, naming the error", () => {
    const broken: ToyCheck = {
      id: "broken",
      severity: "flag",
      covers: ["dueDate", "customer"],
      run: () => {
        throw new Error("no such date");
      },
    };
    const findings = contractChecks(toy([broken, fires("after", "flag")]), values, run);
    expect(findings).toEqual([
      {
        checkId: "broken",
        checkKind: "contract",
        severity: "blocker",
        path: ["dueDate", "customer"],
        message: "The check threw: no such date",
      },
      expect.objectContaining({ checkId: "after" }),
    ]);
  });

  it("turn a check that reads an undeclared lookup or returns no list into a blocker", () => {
    const unknownLookup = {
      id: "unknown_lookup",
      severity: "blocker",
      covers: ["total"],
      run: (_v: unknown, ctx: { recorded(name: string): unknown }) => ctx.recorded("get_other"),
    } as unknown as ToyCheck;
    const notAList = {
      id: "not_a_list",
      severity: "flag",
      covers: ["total"],
      run: () => undefined,
    } as unknown as ToyCheck;
    const findings = contractChecks(toy([unknownLookup, notAList]), values, run);
    expect(findings.map((f) => [f.checkId, f.severity])).toEqual([
      ["unknown_lookup", "blocker"],
      ["not_a_list", "blocker"],
    ]);
    expect(findings[0]?.message).toMatch(/get_other/);
    expect(findings[1]?.message).toMatch(/returned undefined/);
  });

  it("marks a flag's findings revisable only when the check lets the agent revise", () => {
    const revisable = { ...fires("tone", "flag"), revise: true } as ToyCheck;
    const findings = contractChecks(
      toy([revisable, fires("plain", "flag"), fires("stop", "blocker")]),
      values,
      run,
    );
    expect(findings.map((f) => [f.checkId, f.revise])).toEqual([
      ["tone", true],
      ["plain", undefined],
      ["stop", undefined],
    ]);
    const broken = { ...revisable, run: () => undefined } as unknown as ToyCheck;
    expect(contractChecks(toy([broken]), values, run)[0]).toMatchObject({
      severity: "blocker",
    });
    expect(contractChecks(toy([broken]), values, run)[0]?.revise).toBeUndefined();
  });

  describe("gates", () => {
    const gate = (id: string, fire: boolean): ToyCheck =>
      ({
        ...(fire ? fires(id, "blocker") : quiet(id)),
        severity: "blocker",
        gate: true,
      }) as ToyCheck;

    it("stop the checks after a gate that reports a finding", () => {
      expect(
        ids(toy([fires("before", "flag"), gate("gate", true), fires("after", "blocker")])),
      ).toEqual(["before", "gate"]);
    });

    it("let the checks after a quiet gate run", () => {
      expect(ids(toy([gate("gate", false), fires("after", "flag")]))).toEqual(["after"]);
    });

    it("don't stop on a blocker that isn't a gate", () => {
      expect(ids(toy([fires("first", "blocker"), fires("second", "flag")]))).toEqual([
        "first",
        "second",
      ]);
    });

    it("stop when the gate throws, since what it guards is unknown", () => {
      const throwing: ToyCheck = {
        id: "gate",
        severity: "blocker",
        gate: true,
        covers: ["total"],
        run: () => {
          throw new Error("boom");
        },
      };
      expect(ids(toy([throwing, fires("after", "flag")]))).toEqual(["gate"]);
    });
  });
});
