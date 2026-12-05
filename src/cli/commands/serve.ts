import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

export function registerServe(program: Command, handlers: Handlers): void {
  program
    .command("serve")
    .description("Serve the contracts' tools over stdio, recording every run in the ledger.")
    .argument("<modules...>", "Modules that export contracts.")
    .option("--label <label>", "A label for these runs' population.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((modules: string[], options: { label?: string; db: string }) =>
      handlers.serve({
        modules,
        db: options.db,
        ...(options.label === undefined ? {} : { label: options.label }),
      }),
    );
}
