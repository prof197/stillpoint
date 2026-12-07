import { fileURLToPath } from "node:url";
import { isContract } from "stillpoint";
import { SPEND_FILE } from "../agent/budget.ts";
import { readPrices } from "../agent/prices.ts";
import { LEDGERS_DIR } from "../agent/results.ts";
import { judgmentsCommand } from "./command.ts";

// Answers the donor letter's judgment for its committed agent-eval runs, so replay and the
// promotion case judge them with no key. A dry run by default: it prints how many requests the
// cache lacks and what they could cost. `--live` calls the pinned model for those, within the
// agent evals' spend cap, only after the owner has approved the dry run's estimate.
const NAME = "donor_thank_you";

const module: Record<string, unknown> = await import("../../examples/donor-letter/contract.ts");
const contract = Object.values(module)
  .filter(isContract)
  .find((candidate) => candidate.name === NAME);
if (contract === undefined) throw new Error(`examples/donor-letter/contract.ts exports no ${NAME}`);

const { output, exitCode } = await judgmentsCommand(
  {
    contract,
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
