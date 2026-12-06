import { type Command, Option } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerEvals(program: Command, handlers: Handlers): void {
  const evals = program
    .command("evals")
    .description("Export labeled cases and file the corrections waiting in the eval backlog.");

  evals
    .command("export")
    .description("Write every labeled case to a cases folder beside its contract's module.")
    .argument("<modules...>", "Modules that export the contracts.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((contracts: string[], options: { db: string }) =>
      handlers.evalsExport({ db: options.db, contracts }),
    );

  evals
    .command("backlog")
    .description("List the corrections waiting for a person to file them.")
    .argument("<modules...>", "Modules that export the contracts.")
    .action((contracts: string[]) => handlers.evalsBacklog({ contracts }));

  evals
    .command("file")
    .description("File a waiting correction as a check eval, an agent eval or can't be checked.")
    .argument("<case>", "The case: its run id and review seq, as <run>.<seq>.")
    .argument("<modules...>", "Modules that export the contracts.")
    .addOption(
      new Option("--as <where>", "Where it goes.")
        .choices(["check_eval", "agent_eval", "cant_check"])
        .makeOptionMandatory(),
    )
    .requiredOption("--by <name>", "Who is filing it.")
    .option("--check <id>", "For a check eval: the check that catches it.")
    .option("--fields <names...>", "For can't be checked: the fields no check can judge.", [])
    .option("--note <text>", "Why.")
    .action(
      (
        caseId: string,
        contracts: string[],
        options: {
          as: "check_eval" | "agent_eval" | "cant_check";
          by: string;
          check?: string;
          fields: string[];
          note?: string;
        },
      ) => handlers.evalsFile({ contracts, caseId, ...options }),
    );
}
