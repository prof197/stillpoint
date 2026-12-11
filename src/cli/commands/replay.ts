import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";
import { DEFAULT_ANSWERS } from "../judged.ts";

const POPULATION =
  "The live population whose fulfiller replays, as stats and review list print it. Leave it out for a version with no runs yet: it's worked out from --contracts and --fulfiller, and printed.";

/**
 * `replay [population]` fills a population's captured cases again with its fulfiller, under its
 * contract's version, and records the replays apart from live runs; `replay waiting` lists the
 * replays with fields only a person can judge, and `replay judge` records that person's call.
 */
export function registerReplay(program: Command, handlers: Handlers): void {
  const replay = program
    .command("replay")
    .description(
      "Replay captured cases through a population's fulfiller, or judge the fields no case labeled.",
    );

  replay
    .command("waiting")
    .description("List the replays whose new fields wait for a person to judge them.")
    .option("--population <key>", "Only this replay population's replays.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((options: { population?: string; db: string }) => handlers.replayWaiting(options));

  replay
    .command("judge")
    .description("Judge a replay's new fields right or wrong, every one of them.")
    .argument("<run>", "The replay run's id, as replay waiting prints it.")
    .requiredOption("--by <name>", "The person judging.")
    .option("--right <fields...>", "The new fields the replay got right.", [])
    .option("--wrong <fields...>", "The new fields the replay got wrong.", [])
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (runId: string, options: { by: string; right: string[]; wrong: string[]; db: string }) =>
        handlers.replayJudge({ runId, ...options }),
    );

  // `replay [population]` runs this default subcommand, so waiting and judge stay subcommands.
  // Replay's help is this command's, with the two subcommands listed under it: one usage line,
  // since a hidden command has no listing of its own.
  const run = replay
    .command("run", { isDefault: true, hidden: true })
    .description("Replay a population's captured cases through its fulfiller.")
    .configureHelp({ commandUsage: () => "stillpoint replay [options] [population]" })
    .argument("[population]", POPULATION)
    .requiredOption(
      "--fulfiller <module>",
      "The module that exports the population's fulfiller, at the version and config it ran.",
    )
    .requiredOption(
      "--contracts <modules...>",
      "Modules that export the population's contract version.",
    )
    .option(
      "--answers <path>",
      `A judgment answer cache (JSONL) whose answers replay reuses; with --live, new answers are kept there. Default: ${DEFAULT_ANSWERS}.`,
    )
    .option(
      "--dry-run",
      "Replay without recording, and estimate what asking the pinned model for the missing judgment answers could cost.",
      false,
    )
    .option(
      "--live",
      "Ask the pinned model for judgment answers no cache or run holds, within --max-usd.",
      false,
    )
    .option(
      "--max-usd <dollars>",
      "With --live, the most the model calls may spend; a call that could pass it isn't sent.",
      Number,
    )
    .option("--label <label>", "The label the population's live runs carry, if its key names one.")
    .option(
      "--by <name>",
      "The person running the replay; recorded as the automated replay when not given.",
    )
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        population: string | undefined,
        options: {
          fulfiller: string;
          contracts: string[];
          answers?: string;
          dryRun: boolean;
          live: boolean;
          maxUsd?: number;
          label?: string;
          by?: string;
          db: string;
        },
      ) => handlers.replay({ ...(population === undefined ? {} : { population }), ...options }),
    );
  replay.configureHelp({
    formatHelp: (command, helper) => {
      const width = helper.padWidth(command, helper);
      const listed = helper
        .visibleCommands(command)
        .filter((each) => each.name() !== "help")
        .map((each) =>
          helper.formatItem(
            helper.subcommandTerm(each),
            width,
            helper.subcommandDescription(each),
            helper,
          ),
        );
      return `${run.helpInformation().trimEnd()}\n\nCommands:\n${listed.join("\n")}\n`;
    },
  });
}
