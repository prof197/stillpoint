import { readdirSync, readFileSync } from "node:fs";
import { fixtureSchema, goldenOfferSchema, judgmentRequest, runFromFixture } from "stillpoint";
import { describe, expect, it } from "vitest";
import { PAGE_CHARACTERS } from "../../examples/donor-letter/contract.ts";
import { evalContract, readInputs } from "./contracts.ts";
import { judgmentRequestBytes } from "./dry-run.ts";

const DONOR = new URL("../../examples/donor-letter/", import.meta.url);
const readJson = (path: string): unknown => JSON.parse(readFileSync(new URL(path, DONOR), "utf8"));

describe("judgmentRequestBytes", () => {
  const entry = evalContract("donor_thank_you");

  it("bounds every golden letter of up to a page by the largest request the inputs make", async () => {
    const bytes = await judgmentRequestBytes(entry, readInputs(entry));
    expect(bytes.bound).toBe(bytes.typical + 5 * PAGE_CHARACTERS);
    let checked = 0;
    for (const name of readdirSync(new URL("golden/", DONOR))) {
      const golden = goldenOfferSchema.parse(readJson(`golden/${name}`));
      const letter = golden.offer.values.letter;
      if (typeof letter !== "string" || letter.length > PAGE_CHARACTERS) continue;
      const fixture = fixtureSchema.parse(readJson(`fixtures/${golden.fixture}.json`));
      const run = await runFromFixture(entry.contract, fixture);
      const request = judgmentRequest(entry.contract, golden.offer, run);
      expect(Buffer.byteLength(JSON.stringify(request))).toBeLessThanOrEqual(bytes.typical);
      checked += 1;
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("refuses a judged contract that gives a judged field no size", async () => {
    const { judgedSizes: _, ...unsized } = entry;
    await expect(judgmentRequestBytes(unsized, readInputs(entry))).rejects.toThrow(
      /judged field "letter" has no size/,
    );
  });
});
