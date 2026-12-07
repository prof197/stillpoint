import { formatStats, statsOf } from "../stats/index.ts";
import { importFromPath } from "./check.ts";
import { loadContracts } from "./contracts.ts";
import type { HandlerOptions } from "./create.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";
import { readJudgedFiles } from "./judged.ts";

/**
 * The stats command's handler. It opens the ledger and reads the clock through the options, so
 * a test fixes the instant abandonment is worked out against.
 */
export function statsHandlers(options: HandlerOptions): Pick<Handlers, "stats"> {
  const { openLedger, now, output, importModule = importFromPath } = options;
  return {
    async stats({ db, contracts, population, json, answers, labels }) {
      if (openLedger === undefined || now === undefined) {
        const lacking = [
          ...(openLedger === undefined ? ["a ledger to open"] : []),
          ...(now === undefined ? ["a clock to read"] : []),
        ];
        throw new CommandFailure([
          `stillpoint stats isn't available here: it needs ${lacking.join(" and ")}`,
        ]);
      }
      // Contracts are optional: without them stats still report, listing only checks that fired.
      const loaded = contracts.length === 0 ? [] : await loadContracts(contracts, importModule);
      const judged = readJudgedFiles({ answers, labels });
      const report = await statsOf(await openLedger(db), {
        at: now(),
        ...judged,
        ...(loaded.length === 0 ? {} : { contracts: loaded }),
        ...(population === undefined ? {} : { population }),
      });
      const lines = json ? JSON.stringify(report, null, 2).split("\n") : formatStats(report);
      for (const line of lines) output.out(line);
    },
  };
}
