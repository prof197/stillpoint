import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoop, MemoryLedger, run, validate } from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "../examples/quickstart/contract.ts";
import { fulfiller } from "../examples/quickstart/fulfiller.ts";
import { refund } from "../examples/quickstart.ts";
import { serveOverStdio } from "./e2e/processes.ts";

const NODE = [
  "--conditions=source",
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
];
const script = fileURLToPath(new URL("../examples/quickstart.ts", import.meta.url));
const cli = fileURLToPath(new URL("../src/cli/main.ts", import.meta.url));

describe("the README's quickstart", () => {
  it("blocks a refund larger than what's left on the order", () => {
    const sources = [
      {
        id: "get_order-1",
        kind: "lookup" as const,
        lookup: "get_order",
        args: { orderId: "order-001" },
        content: { chargedCents: 12000, refundedCents: 2000 },
      },
    ];
    const offer = (refundCents: number) => ({
      values: { refundCents },
      citations: { refundCents: [{ source: "get_order-1" }] },
    });
    const context = { input: { orderId: "order-001" }, startedAt: "2026-06-01T09:00:00Z", sources };
    expect(validate(refund, offer(12000), context).findings).toMatchObject([
      { checkId: "not_more_than_left", severity: "blocker", message: "10000 is left" },
    ]);
    expect(validate(refund, offer(10000), context).outcome).toBe("valid");
  });

  it("runs as written: the run waits for a person, who approves it from the CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "quickstart-"));
    const out = execFileSync(process.execPath, [...NODE, script], { cwd: dir, encoding: "utf8" });
    const [runId, result] = out.trim().split(" ");
    expect(result).toBe("review");
    const stillpoint = (...args: string[]) =>
      execFileSync(process.execPath, [...NODE, cli, ...args, "--db", join(dir, "runs.db")], {
        encoding: "utf8",
      });
    expect(stillpoint("review", "list")).toContain(`${runId}  refund@1  assist`);
    const offer = /To approve offer (\d+)/.exec(stillpoint("review", "show", runId ?? ""))?.[1];
    expect(
      stillpoint("approve", runId ?? "", "--offer", offer ?? "", "--by", "reviewer-one"),
    ).toContain("settled by reviewer-one");
    expect(stillpoint("review", "list")).toContain("No runs are waiting for review.");
  });

  it("serves as written: an MCP client sees the refund's tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quickstart-"));
    const server = await serveOverStdio({
      modules: [script],
      db: join(dir, "runs.db"),
      label: "quickstart",
    });
    try {
      const { tools } = await server.client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "refund__get_order",
        "refund__get_run",
        "refund__offer",
        "refund__start_run",
        "refund__submit",
      ]);
    } finally {
      await server.close();
    }
  });
});

describe("the quickstart's invoice step", () => {
  const step = fileURLToPath(new URL("../examples/quickstart/fulfiller.ts", import.meta.url));
  const contractFile = fileURLToPath(
    new URL("../examples/quickstart/contract.ts", import.meta.url),
  );

  it("runs as written into ./stillpoint.db, and a person approves it from the CLI", () => {
    const dir = mkdtempSync(join(tmpdir(), "quickstart-"));
    const out = execFileSync(process.execPath, [...NODE, step], { cwd: dir, encoding: "utf8" });
    const [runId, result] = out.trim().split(" ");
    // A new step starts at assist, so even a clean run waits for a person.
    expect(result).toBe("review");
    const stillpoint = (...args: string[]) =>
      execFileSync(process.execPath, [...NODE, cli, ...args], { cwd: dir, encoding: "utf8" });
    expect(stillpoint("review", "list")).toContain(`${runId}  draft_invoice@1  assist`);
    const offer = /To approve offer (\d+)/.exec(stillpoint("review", "show", runId ?? ""))?.[1];
    expect(
      stillpoint("approve", runId ?? "", "--offer", offer ?? "", "--by", "reviewer-one"),
    ).toContain("settled by reviewer-one");
    expect(stillpoint("review", "list")).toContain("No runs are waiting for review.");
  });

  it("flags tax added to a proposal that already includes it, citing each value's read", async () => {
    const ledger = new MemoryLedger();
    const api = createLoop({ ledger, contracts: [contract] });
    const outcome = await run(contract, "prop-124", fulfiller, { api });
    const offer = outcome.attempts[0]?.offerResult;
    expect(offer?.findings).toMatchObject([
      { checkId: "taxIncluded", severity: "flag", message: "Tax already in proposal" },
    ]);
    const sent = (await ledger.events(outcome.runId)).flatMap((event) =>
      event.type === "offer_made" ? [event.sent] : [],
    );
    expect(sent).toEqual([
      {
        values: { taxCents: 6400, totalCents: 86400 },
        citations: {
          taxCents: [{ source: "client-1" }],
          totalCents: [{ source: "proposal-1" }],
        },
      },
    ]);
  });

  it("serves as written: an MCP client sees the step's tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quickstart-"));
    const server = await serveOverStdio({
      modules: [contractFile],
      db: join(dir, "stillpoint.db"),
      label: "quickstart",
    });
    try {
      const { tools } = await server.client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "draft_invoice__client",
        "draft_invoice__get_run",
        "draft_invoice__offer",
        "draft_invoice__proposal",
        "draft_invoice__start_run",
        "draft_invoice__submit",
      ]);
    } finally {
      await server.close();
    }
  });
});
