import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cachedAnswersSchema,
  createLoop,
  findingPaths,
  judgmentRequest,
  MemoryLedger,
  runFromFixture,
  type Source,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import { type Example, examples, fixtureOf, offerFor } from "./goldens.ts";
import { goldenJudgment, passingAnswers, writeGoldenAnswers } from "./judgment.ts";

const judged = examples.filter((example) => example.contract.judgment !== undefined);

describe("the golden judgment source", () => {
  it("has a judged example to answer", () => {
    expect(judged.map((example) => example.name)).toContain("donor-letter");
  });

  describe.each(judged)("$name", (example) => {
    const answered = example.golden.filter(({ golden }) => golden.answers !== undefined);

    it.each(answered)(
      "answers $id with its own answers, on a run citing its loop's ids",
      async ({ golden }) => {
        const source = await goldenJudgment(examples);
        const fixture = fixtureOf(example, golden);
        const loop = createLoop({
          ledger: new MemoryLedger(),
          contracts: [example.contract],
          judgment: source,
          now: () => "2026-01-01T09:00:00Z",
          newRunId: () => "run-001",
        });
        const { runId } = await loop.startRun(example.contract.name, fixture.input);
        const sources: Source[] = [];
        const ids = new Map<string, string>();
        for (const call of fixture.lookups) {
          const { sourceId, result } = await loop.lookup(runId, call.lookup, call.args);
          ids.set(call.source, sourceId);
          sources.push({
            id: sourceId,
            kind: "lookup",
            lookup: call.lookup,
            args: call.args,
            content: result,
          });
        }
        for (const { source, content } of fixture.supplied) {
          sources.push({ id: source, kind: "supplied", content });
        }
        const { values, citations } = offerFor(golden, fixture, ids);
        // The loop's ids differ from the fixture's, or this would prove nothing.
        expect([...ids.values()]).not.toEqual([...ids.keys()]);

        const draft = { values, citations: citations ?? {} };
        const reply = await source(judgmentRequest(example.contract, draft, { sources }));
        expect(reply).toEqual({ ok: true, answers: golden.answers, cached: true, costUsd: 0 });
      },
    );

    // The fallback stands in for a model on every golden offer without answers, so it must
    // leave each one's route to its checks.
    it.each(example.golden)("raises no finding on $id with passing answers", async ({ golden }) => {
      const { contract } = example;
      const parsed = Object.entries(contract.fields).map(
        ([name, field]) => [name, field.schema.safeParse(golden.offer.values[name])] as const,
      );
      if (!parsed.every(([, result]) => result.success)) return;
      const values = Object.fromEntries(parsed.map(([name, result]) => [name, result.data]));
      const run = await runFromFixture(contract, fixtureOf(example, golden));
      const answers = passingAnswers(judgmentRequest(contract, golden.offer, run));
      const findings = contract.judgment?.judge(answers as never, values as never) ?? [];
      expect(findings.map((f) => [f.severity, findingPaths(f.path)])).toEqual([]);
    });
  });

  it("writes a cache file holding each judged golden offer's answers once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillpoint-answers-"));
    try {
      const file = join(dir, "answers.jsonl");
      await writeGoldenAnswers(examples, file);
      const entries = (await readFile(file, "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => cachedAnswersSchema.parse(JSON.parse(line)));
      expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length);
      const goldens = judged.flatMap((example) => example.golden);
      for (const { golden } of goldens.filter(({ golden }) => golden.answers !== undefined)) {
        expect(entries.map((entry) => entry.answers)).toContainEqual(golden.answers);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses two golden offers that ask the same request but want different answers", async () => {
    const [example] = judged;
    if (example === undefined) throw new Error("No judged example");
    const first = example.golden.find(({ golden }) => golden.answers !== undefined);
    if (first === undefined) throw new Error("No golden offer with answers");
    const twin = {
      id: `${first.id}-twin`,
      golden: { ...first.golden, answers: { ...first.golden.answers, extra: true } },
    };
    const doubled: Example = { ...example, golden: [first, twin] };
    await expect(goldenJudgment([doubled])).rejects.toThrow(/ask the same judgment request/);
  });
});
