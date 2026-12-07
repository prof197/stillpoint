import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";
import { ANSWERS_HELP, LABELS_HELP } from "../judged.ts";

const POPULATION = "The population's key, as stats and review list print it.";
const CONTRACTS = "Modules that export the contracts, every kept version of each.";

/**
 * `promote show` prints a population's case; `promote`, `keep` and `demote` record a named
 * person's decision on the case they read, which they name by its hash.
 */
export function registerPromote(program: Command, handlers: Handlers): void {
  const promote = program
    .command("promote")
    .description("Show a population's promotion case, or promote it from assist to auto.");

  promote
    .command("show")
    .description("Print the case for moving a population between rungs, with its hash.")
    .argument("<population>", POPULATION)
    .requiredOption("--contracts <modules...>", CONTRACTS)
    .option("--json", "Print the case as JSON.", false)
    .option("--answers <path>", ANSWERS_HELP)
    .option("--labels <files...>", LABELS_HELP)
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        population: string,
        options: {
          contracts: string[];
          json: boolean;
          answers?: string;
          labels?: string[];
          db: string;
        },
      ) => handlers.promoteShow({ population, ...options }),
    );

  // `promote <population>` runs this default subcommand, so `promote show` stays a subcommand.
  // Commander checks a parent's required options even when a subcommand runs, so promote can't
  // take the decision's options itself; its help prints the hidden subcommand's instead, under
  // the usage a person types.
  const decide = promote
    .command("decide", { isDefault: true, hidden: true })
    .description("Promote a population from assist to auto.")
    .configureHelp({ commandUsage: () => "stillpoint promote [options] <population>" });
  decision(decide, "promote", handlers);
  promote.addHelpText("after", () => `\n${decide.helpInformation().trimEnd()}`);
  decision(
    program.command("keep").description("Record a decision to leave a population where it is."),
    "keep",
    handlers,
  );
  decision(
    program.command("demote").description("Move a population from auto back to assist."),
    "demote",
    handlers,
  );
}

function decision(
  command: Command,
  action: "promote" | "keep" | "demote",
  handlers: Handlers,
): void {
  command
    .argument("<population>", POPULATION)
    .requiredOption("--by <name>", "The person deciding.")
    .requiredOption("--reason <text>", "Why.")
    .requiredOption("--case <hash>", "The hash of the case you read, as promote show prints it.")
    .requiredOption("--contracts <modules...>", CONTRACTS)
    // The case is built again to check its hash, so it must read the answers promote show read.
    .option("--answers <path>", `${ANSWERS_HELP} Give what promote show was given, if anything.`)
    .option("--labels <files...>", `${LABELS_HELP} Give what promote show was given, if anything.`)
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        population: string,
        options: {
          by: string;
          reason: string;
          case: string;
          contracts: string[];
          answers?: string;
          labels?: string[];
          db: string;
        },
      ) =>
        handlers.decide({
          db: options.db,
          contracts: options.contracts,
          population,
          action,
          by: options.by,
          reason: options.reason,
          caseHash: options.case,
          ...(options.answers === undefined ? {} : { answers: options.answers }),
          ...(options.labels === undefined ? {} : { labels: options.labels }),
        }),
    );
}
