import { type Command, Option } from "commander";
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
    .addOption(
      new Option(
        "--rehash",
        "After a parser upgrade, take every fingerprint again with the installed parser; refused if any source changed since the lockfile was written.",
      )
        .default(false)
        .conflicts("write"),
    )
    .option(
      "--since <revision>",
      "Hold the lockfile to the one at this git revision: a change of parser or scheme since then can't come with a change to any entry's source.",
    )
    .action(
      (
        modules: string[],
        options: { lock: string; write: boolean; rehash: boolean; since?: string },
      ) => handlers.check({ modules, ...options }),
    );
}
