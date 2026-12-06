import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLoop, EMPTY_DRAFT, MemoryLedger, mergeOffer, run, validate } from "stillpoint";
import { afterEach, describe, expect, it } from "vitest";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { EVAL_CONTRACTS, evalContract, readInputs } from "./contracts.ts";
import { provenOffer, tempDir } from "./proof.ts";
import { isScoredPath } from "./reviewer.ts";

// The inputs are only worth scoring against if their right values are right: each
// must pass its contract's checks when cited to what the lookups return, the way the reviewer
// cites them. The values are read from the input files, never repeated here.

describe("the agent-eval inputs", () => {
  for (const entry of EVAL_CONTRACTS) {
    const inputs = readInputs(entry);

    it(`${entry.contract.name} has ten inputs, each with its own record`, () => {
      expect(inputs.length).toBeGreaterThanOrEqual(10);
      expect(new Set(inputs.map((input) => input.id)).size).toBe(inputs.length);
      for (const input of inputs) expect(["hand_written", "computed"]).toContain(input.from.kind);
    });

    for (const input of inputs) {
      const { from } = input;
      if (from.kind !== "computed") continue;
      it(`${entry.contract.name} ${input.id}: holds the right values its module computes`, async () => {
        const module = await import(new URL(`../../${from.by}`, import.meta.url).href);
        expect(input.right).toEqual(module.rightValues(input.input));
      });
    }

    for (const input of inputs) {
      it(`${entry.contract.name} ${input.id}: the right values pass every blocker`, async () => {
        const proof = await provenOffer(entry.contract, input);
        const judged = validate(entry.contract, mergeOffer(EMPTY_DRAFT, proof.offer), proof.run);
        const blockers = judged.findings
          .filter((finding) => finding.severity === "blocker")
          .map((finding) => `${finding.checkId} at ${finding.path.join(", ")}`);
        expect(blockers).toEqual([]);
        const scoredMissing = judged.missing.filter((field) => Object.hasOwn(input.right, field));
        expect(scoredMissing).toEqual([]);
        // Every field is either scored or left free on purpose.
        for (const field of Object.keys(entry.contract.fields)) {
          const free = entry.freeFields.includes(field);
          expect(Object.hasOwn(input.right, field) !== free).toBe(true);
        }
      });
    }
  }

  it("expense_split: plain_splitter, which no model touches, agrees on every balance", async () => {
    const entry = evalContract("expense_split");
    for (const input of readInputs(entry)) {
      const loop = createLoop({
        ledger: new MemoryLedger(),
        contracts: [entry.contract],
        now: () => "2026-12-01T09:00:00Z",
        newRunId: () => `split-${input.id}`,
      });
      const outcome = await run(entry.contract, input.input as { tripId: string }, splitter, {
        api: loop,
      });
      const offered = outcome.attempts.at(-1)?.offer.values as Record<string, unknown>;
      expect(offered.balances, input.id).toEqual(input.right.balances);
    }
  });

  it("meeting_action_items: every input leaves the task and quote unscored", () => {
    const entry = evalContract("meeting_action_items");
    expect(entry.freeFields).toEqual(["items.task", "items.quote"]);
    for (const input of readInputs(entry)) {
      expect(input.unscoredParts).toEqual(["items.task", "items.quote"]);
      expect(isScoredPath("items.0.owner", input.right, input.unscoredParts)).toBe(true);
      expect(isScoredPath("items.0.task", input.right, input.unscoredParts)).toBe(false);
    }
  });
});

describe("readInputs", () => {
  let remove = () => {};
  afterEach(() => remove());

  /** A copy of one example's inputs, with one file rewritten. */
  function withInput(
    folder: string,
    file: string,
    change: (input: Record<string, unknown>) => void,
  ) {
    const temp = tempDir();
    remove = temp.remove;
    const source = new URL(`../../examples/${folder}/inputs/`, import.meta.url);
    const dir = join(temp.dir, folder, "inputs");
    mkdirSync(dir, { recursive: true });
    cpSync(source, dir, { recursive: true });
    const path = join(dir, file);
    const input = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    change(input);
    writeFileSync(path, JSON.stringify(input));
    return temp.dir;
  }

  it("refuses a right value for a free field", () => {
    const dir = withInput("donor-letter", "gift-001.json", (input) => {
      (input.right as Record<string, unknown>).letter = "Dear Sample,";
    });
    expect(() => readInputs(evalContract("donor_thank_you"), dir)).toThrow(
      /"letter", which is free/,
    );
  });

  it("refuses a scored list that doesn't leave its free parts unscored", () => {
    const dir = withInput("meeting-actions", "mtg-001.json", (input) => {
      delete input.unscoredParts;
    });
    expect(() => readInputs(evalContract("meeting_action_items"), dir)).toThrow(
      /scores "items.task", which is free/,
    );
  });

  it("refuses an input that pairs its list other than its contract does", () => {
    const dir = withInput("invoice", "job-007-first.json", (input) => {
      delete input.match;
    });
    expect(() => readInputs(evalContract("invoice_from_po"), dir)).toThrow(
      /must pair its lists as \{"lines":\{"by":"part","part":"description"\}\}/,
    );
  });

  it("refuses a meeting item that names no transcript lines to pair by", () => {
    const dir = withInput("meeting-actions", "mtg-001.json", (input) => {
      const items = (input.right as { items: Record<string, unknown>[] }).items;
      delete items[1]?.at;
    });
    expect(() => readInputs(evalContract("meeting_action_items"), dir)).toThrow(
      /mtg-001" has items.1 with no places in "at" to pair by/,
    );
  });

  it("refuses an input whose id isn't its file name", () => {
    const dir = withInput("invoice", "job-001-first.json", (input) => {
      input.id = "job-001-other";
    });
    expect(() => readInputs(evalContract("invoice_from_po"), dir)).toThrow(/holds input/);
  });

  it("refuses an input for another contract", () => {
    const dir = withInput("expense-split", "trip-001.json", (input) => {
      input.contract = "invoice_from_po";
    });
    expect(() => readInputs(evalContract("expense_split"), dir)).toThrow(/fills invoice_from_po/);
  });
});
