import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerReject(program: Command, handlers: Handlers): void {
  program
    .command("reject")
    .description("Close the run without settling it.")
    .argument("<run>", "The run id.")
    .requiredOption("--by <name>", "Who is rejecting.")
    .requiredOption("--reason <text>", "Why.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((runId: string, options: { by: string; reason: string; db: string }) =>
      handlers.reject({ ...options, runId }),
    );
}
