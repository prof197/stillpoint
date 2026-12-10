import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evidenceCommand, evidenceOutputs } from "./command.ts";
import { illustrativeChart, SERIES } from "./illustrative.ts";
import { type MeasuredRow, measuredChart } from "./measured.ts";

describe("the illustrative chart", () => {
  for (const theme of ["light", "dark"] as const) {
    it(`says it's illustrative inside the ${theme} image and prints no number`, () => {
      const svg = illustrativeChart(theme);
      expect(svg).toContain("ILLUSTRATIVE");
      expect(svg).toContain('<title id="title">Illustrative');
      // Digits belong to the markup's attributes, never to text a reader sees as a measure.
      const text = svg.replace(/<style>.*?<\/style>/s, "");
      const shown = [...text.matchAll(/>([^<]+)</g)].map((match) => match[1] ?? "").join(" ");
      // Version names are the only digits allowed: they label the bump, not a measurement.
      expect(shown.replaceAll(/version \d/g, "")).not.toMatch(/\d/);
    });
  }

  it("holds check misses under runs needing a person at every point", () => {
    for (const point of SERIES) expect(point.miss).toBeLessThan(point.person);
  });
});

describe("the measured chart", () => {
  const row = (over: Partial<MeasuredRow>): MeasuredRow => ({
    population: "c@1 fulfiller=f@1#0",
    contract: "c@1",
    provider: "p",
    model: "m",
    runs: 10,
    clean: 8,
    checkMisses: 0,
    upperBound: 0.3123,
    needPerson: 2,
    reviewer: "automated",
    replayedFrom: [],
    rung: "assist",
    ...over,
  });

  const noBound = ({ upperBound: _, ...rest }: MeasuredRow): MeasuredRow => rest;

  it("titles each mark with its counts and says whose reviews the bound reads", () => {
    const svg = measuredChart([row({}), noBound(row({ model: "n", clean: 0 }))], "light");
    expect(svg).toContain(
      "0 of 8 clean runs passed the checks and were still wrong; at most 31.2%",
    );
    expect(svg).toContain("2 of 10 runs needed a person");
    expect(svg).toContain("no clean run");
    expect(svg).toContain("No population has been promoted.");
    expect(svg).toContain("no person has reviewed these runs");
  });

  it("names promoted populations and people's bounds when there are any", () => {
    const svg = measuredChart(
      [row({ rung: "auto", reviewer: "person" }), row({ model: "n" })],
      "dark",
    );
    expect(svg).toContain("1 of 2 populations are at auto.");
    expect(svg).toContain("1 of 2 bounds read people's reviews");
  });
});

describe("the evidence on the committed eval ledgers", () => {
  // Built once: each build reads every committed ledger and every promotion case.
  const built = evidenceOutputs();

  it("is the evidence the committed ledgers build", async () => {
    const { output, exitCode } = await evidenceCommand(await built, []);
    expect(output).toMatch(/are current/);
    expect(exitCode).toBe(0);
  });

  it("fails naming a stale file, and --write rewrites it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evidence-"));
    const file = join(dir, "chart.svg");
    writeFileSync(file, "old");
    const outputs = [{ file, content: "new" }];
    const stale = await evidenceCommand(outputs, []);
    expect(stale.exitCode).toBe(1);
    expect(stale.output).toContain("chart.svg");
    expect((await evidenceCommand(outputs, ["--write"])).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect((await evidenceCommand(outputs, ["--bogus"])).exitCode).toBe(2);
  });

  it("reads a replayed version over the earlier versions' reviewed runs", async () => {
    const page = (await built).find((o) => o.file.endsWith("index.html"));
    expect(page?.content).toMatch(/replayed from v1/);
  });
});
