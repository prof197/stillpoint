import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerApproveRest(program: Command, handlers: Handlers): void {
  program
    .command("approve-rest")
    .description(
      "Approve every clean run in this run's chain still waiting for a decision, each on its own run, and settle the chain once every run is decided. A run with a flag, a blocker or a gap, or one waiting for its agent, is never approved: it is listed for a decision of its own.",
    )
    .argument("<run>", "Any run in the chain.")
    .requiredOption("--by <name>", "Who is approving.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((runId: string, options: { by: string; db: string }) =>
      handlers.approveRest({ ...options, runId }),
    );
}
