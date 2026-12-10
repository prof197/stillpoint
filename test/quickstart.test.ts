import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { validate } from "stillpoint";
import { describe, expect, it } from "vitest";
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
