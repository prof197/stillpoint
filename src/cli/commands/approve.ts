import { type Command, InvalidArgumentError } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerApprove(program: Command, handlers: Handlers): void {
  program
    .command("approve")
    .description("Approve the offer you saw and settle the run.")
    .argument("<run>", "The run id.")
    .requiredOption("--by <name>", "Who is approving.")
    .requiredOption("--offer <seq>", "The offer you saw, from review show.", positiveInt)
    .option(
      "--verdict <check=verdict...>",
      "A verdict, right or wrong, on each flag you clear.",
      [],
    )
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (runId: string, options: { by: string; offer: number; verdict: string[]; db: string }) =>
        handlers.approve({
          db: options.db,
          runId,
          by: options.by,
          offer: options.offer,
          verdicts: options.verdict,
        }),
    );
}

function positiveInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("Expected a positive integer.");
  return n;
}
