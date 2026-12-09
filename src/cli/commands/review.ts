import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerReview(program: Command, handlers: Handlers): void {
  const review = program.command("review").description("Runs waiting for a person.");
  review
    .command("list")
    .description("List the runs waiting for review, oldest first.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .option("--population <key>", "Only runs in this population.")
    .action((options: { db: string; population?: string }) => handlers.reviewList(options));
  review
    .command("show")
    .description("Show one run: its values, findings, the source behind each value, and reasons.")
    .argument("<run>", "The run id.")
    .option(
      "--contracts <modules...>",
      "Modules that export the run's contract, to show each judgment question and what its answers mean.",
    )
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((runId: string, options: { db: string; contracts?: string[] }) =>
      handlers.reviewShow({ ...options, runId }),
    );
}
