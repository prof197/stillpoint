import { buildCase, createLoop, formatCase, MemoryLedger } from "stillpoint";
import { describe, expect, it } from "vitest";
import { type Example, examples, fixtureOf, goldenNamed, offerFor } from "./goldens.ts";
import { goldenJudgment } from "./judgment.ts";

// The donor letter's case at assist, before and after a person answers its judgment's question:
// code checks cover the letter, but none says whether it's warm, so until a person has answered
// warmth, auto would take the model's answer about the letter unread.

function donorLetter(): Example {
  const found = examples.find((example) => example.name === "donor-letter");
  if (found === undefined) throw new Error("no donor-letter example");
  return found;
}
const donor = donorLetter();
const { contract } = donor;

const READ_AT = "2026-01-01T10:00:00.000Z";

async function reviewedLoop() {
  const ledger = new MemoryLedger();
  let next = 0;
  const loop = createLoop({
    ledger,
    contracts: [contract],
    judgment: await goldenJudgment(examples),
    now: () => "2026-01-01T09:00:00.000Z",
    newRunId: () => `run-00${++next}`,
  });

  /** Fills one golden offer that waits only because the population is at assist. */
  async function fill(id: string) {
    const fixture = fixtureOf(donor, goldenNamed(donor, id));
    const { runId } = await loop.startRun(contract.name, fixture.input);
    const ids = new Map<string, string>();
    for (const call of fixture.lookups) {
      ids.set(call.source, (await loop.lookup(runId, call.lookup, call.args)).sourceId);
    }
    const { values, citations } = offerFor(goldenNamed(donor, id), fixture, ids);
    const { offerSeq } = await loop.offer(runId, { values, citations: citations ?? {} });
    const submitted = await loop.submit(runId, "complete");
    expect(submitted.reasons.map((reason) => reason.kind)).toEqual(["assist"]);
    const { population } = await loop.getRun(runId);
    return { runId, offerSeq, population };
  }

  const settledUnread = async (population: string) => {
    const lines = formatCase(
      await buildCase(ledger, population, { contracts: [contract], at: READ_AT }),
    );
    const start = lines.findIndex((line) => line.startsWith("Settled unread at auto"));
    const end = lines.indexOf("", start);
    return lines.slice(start, end);
  };

  return { loop, fill, settledUnread };
}

describe("the donor letter's case while its judgment is unmeasured", () => {
  it("lists the letter as judged, agreement unmeasured, until a person answers warmth", async () => {
    const { loop, fill, settledUnread } = await reviewedLoop();

    const first = await fill("settled-small-gift-at-three");
    await loop.approve(first.runId, {
      by: "Ada",
      offerSeq: first.offerSeq,
    });
    expect(await settledUnread(first.population)).toEqual([
      "Settled unread at auto:",
      "  judged, agreement unmeasured: letter (warmth)",
    ]);

    const second = await fill("settled-large-gift-at-four");
    expect(second.population).toBe(first.population);
    await loop.approve(second.runId, {
      by: "Ada",
      offerSeq: second.offerSeq,
      answers: { warmth: 4 },
    });
    expect(await settledUnread(second.population)).toEqual([
      "Settled unread at auto: nothing; every field is checked and judged",
    ]);
  });
});
