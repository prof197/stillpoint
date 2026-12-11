import { type Command, InvalidArgumentError } from "commander";
import { type Handlers, parseAssignments } from "../handlers.ts";
import { VERDICT_HELP, VERDICT_SYNTAX } from "../verdicts.ts";

export function registerApprove(program: Command, handlers: Handlers): void {
  program
    .command("approve")
    .description("Approve the offer you saw and settle the run.")
    .argument("<run>", "The run id.")
    .requiredOption("--by <name>", "Who is approving.")
    .requiredOption(
      "--offer <n>",
      "The offer you saw, numbered within the run as review show prints it.",
      positiveInt,
    )
    .option(`--verdict ${VERDICT_SYNTAX}`, VERDICT_HELP, [])
    .option(
      "--answer <question=value...>",
      "Your answer to a judgment question, given blind before you read the model's: the value is JSON, or text.",
      [],
    )
    .option(
      "--contracts <modules...>",
      "Modules that export the run's contract; needed with --answer, to read your answers by its questions.",
    )
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        runId: string,
        options: {
          by: string;
          offer: number;
          verdict: string[];
          answer: string[];
          contracts?: string[];
          db: string;
        },
      ) =>
        handlers.approve({
          db: options.db,
          runId,
          by: options.by,
          offer: options.offer,
          verdicts: options.verdict,
          answers: parseAssignments(options.answer, true),
          ...(options.contracts === undefined ? {} : { contracts: options.contracts }),
        }),
    );
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("Expected a positive integer.");
  return n;
}
