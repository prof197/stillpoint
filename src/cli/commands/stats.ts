import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerStats(program: Command, handlers: Handlers): void {
  program
    .command("stats")
    .description("Report how each population's runs went, from the ledger alone.")
    .option(
      "--contracts <modules...>",
      "Modules that export the contracts, so checks that never fired are listed too.",
      [],
    )
    .option("--population <key>", "Only this population.")
    .option("--json", "Print the report as JSON.", false)
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((options: { contracts: string[]; population?: string; json: boolean; db: string }) =>
      handlers.stats(options),
    );
}
