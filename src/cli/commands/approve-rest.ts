import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerApproveRest(program: Command, handlers: Handlers): void {
  program
    .command("approve-rest")
    .description(
      "Approve every run in this run's chain still waiting for a decision, each on its own run, and settle the chain. Refuses, approving nothing, while any of them has a flag, a blocker or a gap, or waits for its agent.",
    )
    .argument("<run>", "Any run in the chain.")
    .requiredOption("--by <name>", "Who is approving.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((runId: string, options: { by: string; db: string }) =>
      handlers.approveRest({ ...options, runId }),
    );
}
