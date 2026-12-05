import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";
import { DEFAULT_LOCKFILE } from "../lockfile.ts";

export function registerCheck(program: Command, handlers: Handlers): void {
  program
    .command("check")
    .description(
      "Fingerprint each exported contract and fulfiller, and fail when its code changed but its version didn't.",
    )
    .argument("<modules...>", "Modules that export contracts or fulfillers.")
    .option("--lock <path>", "The lockfile.", DEFAULT_LOCKFILE)
    .option(
      "--write",
      "Record new entries and raised versions; a changed fingerprint at the same version is never recorded.",
      false,
    )
    .action((modules: string[], options: { lock: string; write: boolean }) =>
      handlers.check({ modules, lock: options.lock, write: options.write }),
    );
}
