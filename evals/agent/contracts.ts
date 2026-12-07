import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AgentEvalInput,
  type AnyContract,
  agentEvalInputSchema,
  canonicalJson,
  inputFromCase,
  readCaseFiles,
} from "stillpoint";
import { z } from "zod";
import { contract as donorLetter, PAGE_CHARACTERS } from "../../examples/donor-letter/contract.ts";
import { contract as expenseSplit } from "../../examples/expense-split/contract.ts";
import { contract as invoice } from "../../examples/invoice/contract.ts";
import { contract as meetingActions } from "../../examples/meeting-actions/contract.ts";

/** One contract the harness runs, where its inputs live, and what no input can know exactly. */
export interface EvalContract {
  readonly contract: AnyContract;
  /** The example's folder under `examples/`. */
  readonly folder: string;
  /**
   * What an input leaves unscored, because no one can know it value for value: whole fields,
   * which `right` leaves out, and parts of a list's items, as `items.task`, which the input
   * names in `unscoredParts`. That's free text, like a letter or a task's wording, and also a
   * value with many right answers, like the expense split's transfers, where any set that
   * settles everyone in few enough payments is as good as another. The checks still judge
   * them; the cell doesn't.
   */
  readonly freeFields: readonly string[];
  /**
   * How a scored list's items pair with the right ones, where order isn't scored: invoice lines
   * by their exact description, and action items by the transcript lines a person labeled,
   * since an item's wording is free and only where it comes from says which item it is.
   */
  readonly match?: NonNullable<AgentEvalInput["match"]>;
  /**
   * For a contract with a judgment, the characters each judged field is expected to hold at
   * most, which bounds a judgment request for the dry run's estimate: the donor letter's one
   * page, past which its own check flags it.
   */
  readonly judgedSizes?: Readonly<Record<string, number>>;
}

const EXAMPLES_DIR = fileURLToPath(new URL("../../examples/", import.meta.url));

/** Every contract the harness knows, by contract name, in name order. */
export const EVAL_CONTRACTS: readonly EvalContract[] = [
  {
    contract: donorLetter,
    folder: "donor-letter",
    freeFields: ["letter"],
    judgedSizes: { letter: PAGE_CHARACTERS },
  },
  { contract: expenseSplit, folder: "expense-split", freeFields: ["transfers"] },
  {
    contract: invoice,
    folder: "invoice",
    freeFields: [],
    match: { lines: { by: "part", part: "description" } },
  },
  {
    contract: meetingActions,
    folder: "meeting-actions",
    freeFields: ["items.task", "items.quote"],
    match: { items: { by: "cited", part: "quote", lookup: "get_transcript" } },
  },
];

export function evalContract(name: string): EvalContract {
  const found = EVAL_CONTRACTS.find((entry) => entry.contract.name === name);
  if (found === undefined) throw new Error(`The harness has no contract "${name}"`);
  return found;
}

/**
 * A contract's agent-eval inputs: the hand-written ones in `inputs/`, then those drawn from its
 * exported cases in `cases/`, each in name order. An input whose `right` scores something free,
 * that pairs its lists other than the contract does, or whose id or contract doesn't match its
 * file and folder, is refused with its path, so a
 * mislabeled input can't be scored against the wrong values.
 */
export function readInputs(entry: EvalContract, examplesDir = EXAMPLES_DIR): AgentEvalInput[] {
  const dir = join(examplesDir, entry.folder);
  const handWritten = listJson(join(dir, "inputs")).map((path) => {
    const input = parseInput(path);
    const name = path.split(/[\\/]/).at(-1);
    if (name !== `${input.id}.json`) throw new Error(`${path}: holds input "${input.id}"`);
    return input;
  });
  const fromCases = readCaseFiles(join(dir, "cases")).flatMap((file) => {
    const input = inputFromCase(file, {
      freeText: entry.freeFields,
      ...(entry.match !== undefined && { match: entry.match }),
    });
    return input === undefined ? [] : [input];
  });
  const inputs = [...handWritten, ...fromCases];
  const seen = new Set<string>();
  for (const input of inputs) {
    const where = `${entry.folder}: input "${input.id}"`;
    if (input.contract !== entry.contract.name) {
      throw new Error(`${where} fills ${input.contract}, not ${entry.contract.name}`);
    }
    if (seen.has(input.id)) throw new Error(`${where} appears twice`);
    seen.add(input.id);
    for (const field of Object.keys(input.right)) {
      if (!Object.hasOwn(entry.contract.fields, field)) {
        throw new Error(`${where} has a right value for "${field}", which isn't a field`);
      }
      if (entry.freeFields.includes(field)) {
        throw new Error(`${where} has a right value for "${field}", which is free`);
      }
    }
    const unscored = input.unscoredParts ?? [];
    for (const path of entry.freeFields) {
      const field = path.split(".")[0] ?? "";
      if (path.includes(".") && Object.hasOwn(input.right, field) && !unscored.includes(path)) {
        throw new Error(`${where} scores "${path}", which is free: name it in unscoredParts`);
      }
    }
    for (const [field, rule] of Object.entries(entry.match ?? {})) {
      const items = input.right[field];
      if (rule.by !== "cited" || !Array.isArray(items)) continue;
      items.forEach((item, index) => {
        const at = item !== null && typeof item === "object" && !Array.isArray(item) && item.at;
        if (
          !Array.isArray(at) ||
          at.length === 0 ||
          !at.every((place) => typeof place === "string")
        ) {
          throw new Error(`${where} has ${field}.${index} with no places in "at" to pair by`);
        }
      });
    }
    // Every input of a contract pairs its lists the same way, so their cells mean the same.
    const wanted = Object.entries(entry.match ?? {}).filter(([field]) =>
      Object.hasOwn(input.right, field),
    );
    if (canonicalJson(Object.fromEntries(wanted)) !== canonicalJson(input.match ?? {})) {
      throw new Error(
        `${where} must pair its lists as ${canonicalJson(Object.fromEntries(wanted))}`,
      );
    }
  }
  return inputs;
}

function listJson(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => join(dir, name));
}

function parseInput(path: string): AgentEvalInput {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path}: not JSON`);
  }
  const parsed = agentEvalInputSchema.safeParse(data);
  if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
