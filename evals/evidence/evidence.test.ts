import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEDGERS_DIR } from "../agent/results.ts";
import { evidenceCommand, evidenceOutputs } from "./command.ts";
import { attendeeExhibit, dollars, freightExhibit } from "./exhibits.ts";
import { illustrativeChart, SERIES } from "./illustrative.ts";
import { type MeasuredRow, measuredChart } from "./measured.ts";
import { headlineBlock, quickstartBlock, statusBlock } from "./readme.ts";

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

describe("the exhibits, read from committed runs", () => {
  const ledgers = fileURLToPath(LEDGERS_DIR);

  it("shows freight billed on top of a PO that includes it, flagged and fixed in review", () => {
    const shown = freightExhibit(ledgers);
    expect(shown).toContain("The PO is $5,000.00 and includes freight");
    expect(shown).toContain("| Freight $300.00, total $4,800.00, citing the PO |");
    expect(shown).toContain("`freight_already_in_po`, a flag: “The PO already includes freight”");
    expect(shown).toContain("| Freight $0.00, total $4,500.00 |");
  });

  it("shows an owner who wasn't at the meeting, and the agent's own fix", () => {
    const shown = attendeeExhibit(ledgers);
    expect(shown).toContain("The attendees were Alpha, Delta and Echo.");
    expect(shown).toContain("| 3 items, item 3 owned by Foxtrot, with no due date |");
    expect(shown).toContain("`owner_attended`, a blocker: “Foxtrot didn't attend the meeting”");
    expect(shown).toContain("Its next offer: 2 items, owned by Delta and Echo |");
  });

  it("writes amounts the way an invoice does", () => {
    expect([dollars(450000), dollars(-5001), dollars(0)]).toEqual([
      "$4,500.00",
      "−$50.01",
      "$0.00",
    ]);
  });
});

describe("the README's generated blocks", () => {
  const row = (over: Partial<MeasuredRow>): MeasuredRow => ({
    population: "c@1 fulfiller=f@1#0",
    contract: "c@1",
    provider: "p",
    model: "m",
    runs: 10,
    clean: 8,
    checkMisses: 1,
    needPerson: 2,
    reviewer: "automated",
    replayedFrom: [],
    rung: "assist",
    ...over,
  });
  const gates = (wrongAccepted: number, citations: number, contract: number) =>
    ({
      total: { wrongAccepted, stoppedByCitations: citations, stoppedByContract: contract },
    }) as Parameters<typeof headlineBlock>[1];

  it("counts live runs once, leaving out a version that replays them", () => {
    const shown = headlineBlock(
      [row({}), row({ runs: 20, clean: 12, needPerson: 8 }), row({ replayedFrom: [1] })],
      gates(5, 1, 3),
    );
    expect(shown).toContain("2 of 20 clean runs");
    expect(shown).toContain("across 2 populations");
    expect(shown).toContain("10 of 30 finished runs");
    expect(shown).toContain("5 first offers, of which the checks beyond the schema stopped 4");
  });

  it("quotes the quickstart whole and names the declared version", () => {
    expect(quickstartBlock("const a = 1;\n")).toBe("```ts\nconst a = 1;\n```");
    expect(statusBlock("9.8.7")).toMatch(/^Version 9\.8\.7,/);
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

  it("writes a block between its markers, laid out by the formatter, and checks it the same way", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evidence-"));
    const file = join(dir, "doc.md");
    writeFileSync(file, "# Doc\n\n<!-- one:start -->\nold\n<!-- one:end -->\n\nKept.\n");
    const outputs = [{ file, block: "one", inner: "new" }];
    const shout = (text: string) => text.replace("Kept.", "KEPT.");
    expect((await evidenceCommand(outputs, [], shout)).exitCode).toBe(1);
    expect((await evidenceCommand(outputs, ["--write"], shout)).exitCode).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(
      "# Doc\n\n<!-- one:start -->\nnew\n<!-- one:end -->\n\nKEPT.\n",
    );
    expect((await evidenceCommand(outputs, [], shout)).exitCode).toBe(0);
  });

  it("reads a replayed version over the earlier versions' reviewed runs", async () => {
    const page = (await built).find((o) => o.file.endsWith("index.html"));
    expect(page !== undefined && "content" in page && page.content).toMatch(/replayed from v1/);
  });
});
