import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type AnyContract, isContract } from "stillpoint";
import { SPEND_FILE } from "../agent/budget.ts";
import { readPrices } from "../agent/prices.ts";
import { LEDGERS_DIR } from "../agent/results.ts";
import { judgmentsCommand } from "./command.ts";

// Answers the donor letter's judgment for its committed agent-eval runs, so replay and the
// promotion case judge them with no key. A dry run by default: it prints how many requests the
// cache lacks and what they could cost. `--live` calls the pinned model for those, within the
// agent evals' spend cap, only after the owner has approved the dry run's estimate.
const NAME = "donor_thank_you";

const EXAMPLE = new URL("../../examples/donor-letter/", import.meta.url);

async function load(path: string): Promise<AnyContract> {
  const module: Record<string, unknown> = await import(new URL(path, EXAMPLE).href);
  const found = Object.values(module)
    .filter(isContract)
    .find((candidate) => candidate.name === NAME);
  if (found === undefined) throw new Error(`examples/donor-letter/${path} exports no ${NAME}`);
  return found;
}

const contract = await load("contract.ts");
// The frozen versions' answers are tallied beside the current one's, so a reworded question's
// effect reads from the committed cache.
const frozen = readdirSync(EXAMPLE, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^v\d+$/.test(entry.name))
  .map((entry) => entry.name)
  .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const earlier = await Promise.all(frozen.map((dir) => load(`${dir}/contract.ts`)));

const { output, exitCode } = await judgmentsCommand(
  {
    contract,
    earlier,
    ledgersDir: fileURLToPath(new URL(`${NAME}/`, LEDGERS_DIR)),
    answersFile: fileURLToPath(new URL("./answers.jsonl", import.meta.url)),
    spendLog: SPEND_FILE,
    prices: () => readPrices(),
  },
  process.argv.slice(2),
  { now: () => new Date().toISOString() },
);
console.log(output);
process.exitCode = exitCode;
