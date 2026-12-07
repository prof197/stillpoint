import type { Command } from "commander";
import { CITE_HELP, CITE_SYNTAX } from "../citations.ts";
import { type Handlers, parseAssignments } from "../handlers.ts";
import { VERDICT_HELP, VERDICT_SYNTAX } from "../verdicts.ts";

export function registerCorrect(program: Command, handlers: Handlers): void {
  program
    .command("correct")
    .description(
      "Correct fields, stored as your offer; the run settles if no blocker remains, or with --override.",
    )
    .argument("<run>", "The run id.")
    .argument("<field=value...>", "Each field you change; the value is JSON, or text.")
    .requiredOption("--by <name>", "Who is correcting.")
    .requiredOption(
      "--contracts <modules...>",
      "Modules that export the run's contract, to check your values by its rules, and the contracts of any run in its chain that reads a field you change, to fill it again.",
    )
    .option(`--cite ${CITE_SYNTAX}`, CITE_HELP, [])
    .option("--note <field=text...>", "A note on why a field changed.", [])
    .option(`--verdict ${VERDICT_SYNTAX}`, VERDICT_HELP, [])
    .option(
      "--answer <question=value...>",
      "Your answer to a judgment question, given blind before you read the model's: the value is JSON, or text.",
      [],
    )
    .option("--override <reason>", "Settle despite a blocker, for this reason.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        runId: string,
        assignments: string[],
        options: {
          by: string;
          contracts: string[];
          cite: string[];
          note: string[];
          verdict: string[];
          answer: string[];
          override?: string;
          db: string;
        },
      ) =>
        handlers.correct({
          db: options.db,
          contracts: options.contracts,
          runId,
          by: options.by,
          values: parseAssignments(assignments, true),
          notes: parseAssignments(options.note, false) as Record<string, string>,
          cites: options.cite,
          verdicts: options.verdict,
          answers: parseAssignments(options.answer, true),
          ...(options.override === undefined ? {} : { override: options.override }),
        }),
    );
}
