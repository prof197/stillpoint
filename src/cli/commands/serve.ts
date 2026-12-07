import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";
import { DEFAULT_ANSWERS } from "../judged.ts";

export function registerServe(program: Command, handlers: Handlers): void {
  program
    .command("serve")
    .description("Serve the contracts' tools over stdio, recording every run in the ledger.")
    .argument("<modules...>", "Modules that export contracts.")
    .option("--label <label>", "A label for these runs' population.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .option(
      "--answers <path>",
      "The judgment answer cache, for contracts with a judgment.",
      DEFAULT_ANSWERS,
    )
    .option(
      "--live-judgment",
      "Ask a judgment's pinned model when the cache has no answers, with its key from the environment; without it, a miss goes to a person.",
      false,
    )
    .action(
      (
        modules: string[],
        options: { label?: string; db: string; answers: string; liveJudgment: boolean },
      ) =>
        handlers.serve({
          modules,
          db: options.db,
          ...(options.label === undefined ? {} : { label: options.label }),
          answers: options.answers,
          liveJudgment: options.liveJudgment,
        }),
    );
}
