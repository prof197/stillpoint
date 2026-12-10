import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { inputFromCase, readCaseFiles } from "../cases/index.ts";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { MemoryLedger } from "../ledger/index.ts";
import { createLoop } from "../loop/index.ts";
import { createHandlers, type HandlerOptions } from "./create.ts";
import { CommandFailure } from "./handlers.ts";

const JOBS: Record<string, { customer: string; total: number }> = {
  "job-001": { customer: "Customer 1", total: 300 },
  "job-002": { customer: "Customer 2", total: 500 },
};

const getJob = lookup({
  name: "get_job",
  description: "One job by id.",
  input: z.object({ jobId: z.string() }),
  output: z.object({ customer: z.string(), total: z.number().int() }),
  run: ({ jobId }) => {
    const job = JOBS[jobId];
    if (job === undefined) throw new Error(`No job ${jobId}`);
    return job;
  },
});

/**
 * The toy contract as it was reviewed, and as it stands once someone adds the check a wrong
 * total showed was missing. Both live in a module inside a fresh folder, so the cases they
 * export land in that folder's `cases/`.
 */
function contracts() {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-evals-"));
  const base = {
    name: "toy_quote",
    source: pathToFileURL(join(dir, "contract.ts")).href,
    description: "A quote for one job.",
    input: z.object({ jobId: z.string() }),
    lookups: [getJob],
    fields: {
      customer: extracted(z.string()),
      total: derived(z.number().int()),
      note: derived(z.string()),
    },
  };
  const before = defineContract({ ...base, version: 1, checks: [] });
  const after = defineContract({
    ...base,
    version: 2,
    checks: [
      {
        id: "total_matches_job",
        severity: "blocker",
        covers: ["total"],
        run: (v, context) => {
          const job = context.recorded("get_job").at(-1)?.result;
          return job === undefined || v.total === job.total
            ? []
            : [{ path: "total", message: `The job's total is ${job.total}` }];
        },
      },
    ],
  });
  return { dir, cases: join(dir, "cases"), before, after };
}

/**
 * A ledger where reviewer-one approved the agent's right quote for job-001 (run-001), and
 * corrected its quote of 400 for job-002, whose total is 500 (run-002). The checks of v1 pass
 * both offers, so the correction passed the checks and was still wrong.
 */
async function reviewed(contract: ReturnType<typeof contracts>["before"]) {
  const ledger = new MemoryLedger();
  let runs = 0;
  let ticks = 0;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    now: () => new Date(Date.UTC(2026, 2, 1, 9, 0, ticks++)).toISOString(),
    newRunId: () => `run-${String(++runs).padStart(3, "0")}`,
  });
  const quote = async (jobId: string, total: number) => {
    const { runId } = await loop.startRun("toy_quote", { jobId });
    await loop.lookup(runId, "get_job", { jobId });
    await loop.offer(runId, {
      values: { customer: JOBS[jobId]?.customer ?? "", total, note: "Quoted by phone" },
      citations: {
        customer: [{ source: "get_job-1", at: "customer" }],
        total: [{ source: "get_job-1", at: "total" }],
        note: [{ source: "get_job-1" }],
      },
    });
    await loop.submit(runId, "complete");
    return runId;
  };
  const approved = await quote("job-001", 300);
  await loop.approve(approved, { by: "reviewer-one", offerSeq: 3 });
  const corrected = await quote("job-002", 400);
  const result = await loop.correct(corrected, {
    by: "reviewer-one",
    values: { total: 500 },
    notes: { total: "The job's total" },
  });
  expect(result.status).toBe("settled");
  return ledger;
}

function setup(modules: Record<string, unknown>, ledger: MemoryLedger) {
  const lines: string[] = [];
  const options: HandlerOptions = {
    openReview: () => Promise.reject(new Error("The evals commands open no review")),
    openLedger: async () => ledger,
    now: () => "2026-03-02T09:00:00Z",
    importModule: async (path) => (Object.hasOwn(modules, path) ? { contract: modules[path] } : {}),
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
  };
  return { lines, handlers: createHandlers(options), options };
}

async function problemsOf(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CommandFailure);
  return (error as CommandFailure).problems;
}

const fileArgs = {
  caseId: "run-002.6",
  contracts: ["contract.ts"],
  by: "reviewer-two",
  fields: [],
} as const;

describe("evals export", () => {
  it("writes every case of the contracts given and says what it wrote", async () => {
    const { cases, before } = contracts();
    const ledger = await reviewed(before);
    const { lines, handlers } = setup({ "contract.ts": before }, ledger);
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });
    expect(lines).toEqual([
      "Exported 2 cases: 2 written, 0 unchanged.",
      `  ${join(cases, "run-001.5.json")}`,
      `  ${join(cases, "run-002.6.json")}`,
    ]);
    lines.length = 0;
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });
    expect(lines).toEqual(["Exported 2 cases: 0 written, 2 unchanged."]);
  });

  it("reports the cases of contracts it wasn't given", async () => {
    const { before } = contracts();
    const ledger = await reviewed(before);
    const other = defineContract({ ...contracts().before, name: "toy_other" });
    const { lines, handlers } = setup({ "other.ts": other }, ledger);
    await handlers.evalsExport({ db: "x.db", contracts: ["other.ts"] });
    expect(lines).toEqual([
      "No labeled cases to export.",
      "Skipped 2 cases of contracts not given:",
      "  run-001.5  toy_quote",
      "  run-002.6  toy_quote",
    ]);
  });

  it("needs a ledger to read", async () => {
    const { before } = contracts();
    const { options } = setup({ "contract.ts": before }, new MemoryLedger());
    const { openLedger: _, ...rest } = options;
    expect(
      await problemsOf(
        createHandlers(rest).evalsExport({ db: "x.db", contracts: ["contract.ts"] }),
      ),
    ).toEqual(["stillpoint evals export isn't available here"]);
  });
});

describe("approved cases join the agent-eval inputs", () => {
  it("from a person's approval, and from a correction once it's filed as an agent eval", async () => {
    const { cases, before } = contracts();
    const ledger = await reviewed(before);
    const { lines, handlers } = setup({ "contract.ts": before }, ledger);
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });

    const freeText = ["note"];
    const inputs = () =>
      readCaseFiles(cases).flatMap((file) => inputFromCase(file, { freeText }) ?? []);
    expect(inputs()).toEqual([
      {
        contract: "toy_quote",
        id: "case-run-001.5",
        input: { jobId: "job-001" },
        right: { customer: "Customer 1", total: 300 },
        from: { kind: "case", runId: "run-001", reviewSeq: 5 },
      },
    ]);

    lines.length = 0;
    await handlers.evalsFile({ ...fileArgs, as: "agent_eval", note: "Read the wrong line" });
    expect(lines).toEqual([
      "Filed run-002.6 as an agent eval by reviewer-two: the checks were fine, and the agent was wrong.",
      `Wrote ${join(cases, "run-002.6.json")}. Its corrected values join the agent-eval inputs.`,
    ]);
    expect(inputs().map((input) => [input.id, input.right])).toEqual([
      ["case-run-001.5", { customer: "Customer 1", total: 300 }],
      ["case-run-002.6", { customer: "Customer 2", total: 500 }],
    ]);

    // Exporting again rewrites the case from the ledger and keeps the person's filing.
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });
    expect(readCaseFiles(cases)[1]?.filing).toEqual({
      as: "agent_eval",
      by: { kind: "person", name: "reviewer-two" },
      at: "2026-03-02T09:00:00Z",
      note: "Read the wrong line",
    });
  });
});

describe("the eval backlog", () => {
  it("holds a person's correction until it's filed, then drops it", async () => {
    const { cases, before, after } = contracts();
    const ledger = await reviewed(before);
    const { lines, handlers } = setup({ "contract.ts": before, "v2.ts": after }, ledger);
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });

    lines.length = 0;
    await handlers.evalsBacklog({ contracts: ["contract.ts"] });
    const footer = [
      "",
      "File each with: stillpoint evals file <case> <modules...> --as <check_eval|agent_eval|cant_check> --by <name>",
    ];
    expect(lines).toEqual([
      "1 correction waits to be filed, oldest first.",
      "",
      "run-002.6  toy_quote v1  reviewed 2026-03-01T09:00:11.000Z by reviewer-one",
      "  total: 400 → 500  (The job's total)",
      "  passed the checks, still wrong: the current checks pass the agent's offer, so it points to a check eval",
      ...footer,
    ]);

    // Under the contract with the new check, the same case is caught.
    lines.length = 0;
    await handlers.evalsBacklog({ contracts: ["v2.ts"] });
    expect(lines[4]).toBe(
      "  caught: the current checks object: total_matches_job fires on it (blocker at total: The job's total is 500)",
    );

    // A check eval waits for the check that catches it.
    const asCheck = { ...fileArgs, as: "check_eval", check: "total_matches_job" } as const;
    expect(await problemsOf(handlers.evalsFile(asCheck))).toEqual([
      "total_matches_job isn't a check of toy_quote v1. Add the check that catches this case, and raise the contract's version, before filing it as a check eval.",
    ]);
    lines.length = 0;
    await handlers.evalsFile({ ...asCheck, contracts: ["v2.ts"] });
    expect(lines).toEqual([
      "Filed run-002.6 as a check eval by reviewer-two: total_matches_job fires on it (blocker at total: The job's total is 500).",
      `Wrote ${join(cases, "run-002.6.json")}. Commit it with the check: it stays as the check's regression test.`,
    ]);

    lines.length = 0;
    await handlers.evalsBacklog({ contracts: ["contract.ts"] });
    expect(lines).toEqual(["No corrections wait to be filed."]);
    expect(await problemsOf(handlers.evalsFile({ ...asCheck, contracts: ["v2.ts"] }))).toEqual([
      "run-002.6 was filed already, as check_eval by reviewer-two at 2026-03-02T09:00:00Z",
    ]);
    expect(JSON.parse(readFileSync(join(cases, "run-002.6.json"), "utf8")).filing).toEqual({
      as: "check_eval",
      by: { kind: "person", name: "reviewer-two" },
      at: "2026-03-02T09:00:00Z",
      check: "total_matches_job",
    });
  });

  it("files can't be checked, naming the fields that stay unchecked", async () => {
    const { before } = contracts();
    const { lines, handlers } = setup({ "contract.ts": before }, await reviewed(before));
    await handlers.evalsExport({ db: "x.db", contracts: ["contract.ts"] });
    lines.length = 0;
    await handlers.evalsFile({ ...fileArgs, as: "cant_check", fields: ["total"] });
    expect(lines[0]).toBe(
      "Filed run-002.6 as can't be checked by reviewer-two: total stays listed as unchecked.",
    );
  });

  it("needs a clock to file", async () => {
    const { before } = contracts();
    const { options } = setup({ "contract.ts": before }, new MemoryLedger());
    const { now: _, ...rest } = options;
    expect(
      await problemsOf(createHandlers(rest).evalsFile({ ...fileArgs, as: "agent_eval" })),
    ).toEqual(["stillpoint evals file isn't available here"]);
  });
});
