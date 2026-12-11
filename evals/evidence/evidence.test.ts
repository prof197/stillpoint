import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LEDGERS_DIR } from "../agent/results.ts";
import { evidenceCommand, evidenceOutputs } from "./command.ts";
import { attendeeExhibit, dollars, freightExhibit } from "./exhibits.ts";
import { compactChart, compactRows, type MeasuredRow, measuredChart } from "./measured.ts";
import { headlineBlock, statusBlock } from "./readme.ts";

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
    expect(svg).toContain("0 of 8 clean runs needed correction; at most 31.2%");
    expect(svg).toContain("2 of 10 runs were flagged for review");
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

  it("colors check misses orange and flagged output blue, as the README's charts do", () => {
    const svg = measuredChart([row({})], "light");
    expect(svg).toContain(".miss{fill:#f47230}");
    expect(svg).toContain(".person{fill:#257de0}");
  });

  it("compacts each contract version to the range across its models, leaving out replayed rows", () => {
    const compact = compactRows([
      row({ model: "a", clean: 10, upperBound: 0.259, needPerson: 0 }),
      row({ model: "b", clean: 6, upperBound: 0.393, needPerson: 4 }),
      row({ contract: "c@2", replayedFrom: [1] }),
    ]);
    expect(compact).toEqual([
      {
        contract: "c@1",
        models: 2,
        miss: [0, 0],
        bound: [0.259, 0.393],
        flagged: [0, 0.4],
        clean: [6, 10],
        byPeople: 0,
        promoted: 0,
      },
    ]);
    const svg = compactChart(compact, "light");
    expect(svg).toContain("2 models, 6 to 10 clean runs each");
    expect(svg).toContain("the 95% bound runs 25.9% to 39.3% across models");
    expect(svg).toContain("0.0% to 40.0% of runs flagged for review");
    expect(svg).not.toContain("c@2");
  });
});

describe("the exhibits, read from committed runs", () => {
  const ledgers = fileURLToPath(LEDGERS_DIR);

  it("shows freight billed on top of a PO that includes it, flagged and fixed in review", () => {
    const shown = freightExhibit(ledgers);
    expect(shown).toContain("The PO is $5,000.00 and includes freight");
    expect(shown).toContain("| Freight $300.00, total $4,800.00, citing the PO |");
    expect(shown).toContain("`freight_already_in_po`, a flag: “The PO already includes freight”");
    // The total's correction was a label withdrawn after the run, so the fix shows freight alone.
    expect(shown).toMatch(/\| Freight \$0\.00 \|$/m);
    expect(shown).not.toContain("$4,500.00");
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

describe("the headline and the status line", () => {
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
  const gates = (wrongAccepted: number, citations: number, contract: number, atWrapper = 0) =>
    ({
      total: {
        wrongAccepted,
        stoppedByCitations: citations,
        stoppedByContract: contract,
        rightAccepted: 40,
        falseAlarmsByCitations: 3,
        falseAlarmsByContract: 2,
      },
      citationFalseAlarmsAtWrapper: atWrapper,
    }) as Parameters<typeof headlineBlock>[1];

  it("counts live runs once, leaving out a version that replays them", () => {
    const shown = headlineBlock(
      [row({}), row({ runs: 20, clean: 12, needPerson: 8 }), row({ replayedFrom: [1] })],
      gates(5, 1, 3),
    );
    expect(shown).toContain("2 of 20 clean runs");
    expect(shown).toContain("across 2 populations");
    expect(shown).toContain("10 of 30 finished runs");
    expect(shown).toContain(
      "5 first offers, of which the checks beyond the schema stopped 4; the same checks raised false alarms on 5 of 40 right first offers (",
    );
  });

  it("names the false alarms that came from `result.` paths, when any did", () => {
    expect(headlineBlock([row({})], gates(5, 1, 3, 2))).toContain(
      "false alarms on 5 of 40 right first offers, 2 of them from citations whose path starts with `result.` (",
    );
  });

  it("names the declared version", () => {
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
