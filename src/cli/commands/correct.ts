import type { Command } from "commander";
import { type Handlers, parseAssignments } from "../handlers.ts";

export function registerCorrect(program: Command, handlers: Handlers): void {
  program
    .command("correct")
    .description(
      "Correct fields, stored as your offer; the run settles if no blocker remains, or with --override.",
    )
    .argument("<run>", "The run id.")
    .argument("<field=value...>", "Each field you change; the value is JSON, or text.")
    .requiredOption("--by <name>", "Who is correcting.")
    .option("--note <field=text...>", "A note on why a field changed.", [])
    .option(
      "--verdict <check=verdict...>",
      "A verdict, right or wrong, on each flag you clear.",
      [],
    )
    .option("--override <reason>", "Settle despite a blocker, for this reason.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        runId: string,
        assignments: string[],
        options: { by: string; note: string[]; verdict: string[]; override?: string; db: string },
      ) =>
        handlers.correct({
          db: options.db,
          runId,
          by: options.by,
          values: parseAssignments(assignments, true),
          notes: parseAssignments(options.note, false) as Record<string, string>,
          verdicts: options.verdict,
          ...(options.override === undefined ? {} : { override: options.override }),
        }),
    );
}
