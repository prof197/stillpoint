import { buildCase, caseHash, formatCase } from "../promotion/index.ts";
import { importFromPath } from "./check.ts";
import { loadContractVersions } from "./contracts.ts";
import type { HandlerOptions } from "./create.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";
import { readJudgedFiles } from "./judged.ts";

/**
 * The `promote show` command's handler. It opens the ledger and reads the clock through the
 * options, so a test fixes the instant the case is read at, and with it the case's hash.
 */
export function caseHandlers(options: HandlerOptions): Pick<Handlers, "promoteShow"> {
  const { openLedger, now, output, importModule = importFromPath } = options;
  return {
    async promoteShow({ db, contracts, population, json, answers, labels }) {
      if (openLedger === undefined || now === undefined) {
        const lacking = [
          ...(openLedger === undefined ? ["a ledger to open"] : []),
          ...(now === undefined ? ["a clock to read"] : []),
        ];
        throw new CommandFailure([
          `stillpoint promote show isn't available here: it needs ${lacking.join(" and ")}`,
        ]);
      }
      const loaded = await loadContractVersions(contracts, importModule);
      const head = population.split(" ")[0] ?? "";
      if (!loaded.some((contract) => `${contract.name}@${contract.version}` === head)) {
        const given = loaded.map((contract) => `${contract.name}@${contract.version}`);
        throw new CommandFailure([
          `${population} is filled by ${head}, which ${contracts.join(", ")} don't export (they export ${given.join(", ")})`,
        ]);
      }
      const judged = readJudgedFiles({ answers, labels });
      const shown = await buildCase(await openLedger(db), population, {
        contracts: loaded,
        at: now(),
        ...judged,
      });
      const hash = caseHash(shown);
      const lines = json
        ? JSON.stringify({ hash, case: shown }, null, 2).split("\n")
        : [...formatCase(shown), "", `Case ${hash}`];
      for (const line of lines) output.out(line);
    },
  };
}
