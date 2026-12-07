import type { Command } from "commander";
import type { Handlers } from "../handlers.ts";

/**
 * `act approve` records a named person's approval of one act on the exact payload in a file;
 * `act show` lists a run's approvals and what each let through. Performing is left to the code
 * that holds the act, through the act runner: the CLI only approves and reads.
 */
export function registerAct(program: Command, handlers: Handlers): void {
  const act = program
    .command("act")
    .description("Approve an irreversible act on a settled run's work, or show a run's acts.");

  act
    .command("approve")
    .description(
      "Approve one act on the exact payload in a file, once the run and every input have settled.",
    )
    .argument("<run>", "The run whose settled work the act carries out.")
    .requiredOption("--by <name>", "Who is approving.")
    .requiredOption("--act <name>", "The act's name.")
    .requiredOption("--acts <modules...>", "Modules that export the act.")
    .requiredOption("--payload <file>", "The payload as JSON, exactly as it will be performed.")
    .option("--input <runs...>", "Other runs whose settled work the payload draws on.", [])
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action(
      (
        runId: string,
        options: {
          by: string;
          act: string;
          acts: string[];
          payload: string;
          input: string[];
          db: string;
        },
      ) =>
        handlers.actApprove({
          db: options.db,
          runId,
          by: options.by,
          act: options.act,
          acts: options.acts,
          payload: options.payload,
          inputs: options.input,
        }),
    );

  act
    .command("show")
    .description("List a run's act approvals, and the attempt each let through.")
    .argument("<run>", "The run id.")
    .option("--db <path>", "The ledger file.", "stillpoint.db")
    .action((runId: string, options: { db: string }) =>
      handlers.actShow({ db: options.db, runId }),
    );
}
