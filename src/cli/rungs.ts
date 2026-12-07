import { readOnly } from "../ledger/index.ts";
import {
  type BuildCase,
  buildCase,
  type DecisionAction,
  decide,
  PromotionError,
} from "../promotion/index.ts";
import { importFromPath } from "./check.ts";
import { loadContractVersions } from "./contracts.ts";
import type { HandlerOptions } from "./create.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";
import { readJudgedFiles } from "./judged.ts";

const DONE: Record<DecisionAction, string> = {
  promote: "Promoted",
  keep: "Kept",
  demote: "Demoted",
};

/**
 * The handler `promote`, `keep` and `demote` share. It builds the case afresh at this instant and
 * records the decision only if that case is the one the person read. `build` is injectable so the
 * handler can be tested apart from how a case is built.
 */
export function rungHandlers(
  options: HandlerOptions,
  build: BuildCase = buildCase,
): Pick<Handlers, "decide"> {
  const { openLedger, now, output, importModule = importFromPath } = options;
  return {
    async decide(args) {
      const { db, contracts: modules, population, action, by, reason, caseHash } = args;
      if (openLedger === undefined || now === undefined) {
        const lacking = [
          ...(openLedger === undefined ? ["a ledger to open"] : []),
          ...(now === undefined ? ["a clock to read"] : []),
        ];
        throw new CommandFailure([
          `stillpoint ${action} isn't available here: it needs ${lacking.join(" and ")}`,
        ]);
      }
      const contracts = await loadContractVersions(modules, importModule);
      const { answers, labels } = args;
      const judged = readJudgedFiles({ answers, labels });
      const ledger = await openLedger(db);
      const at = now();
      // The builder gets a view that can't record, so building a case can never move a rung.
      const shown = await build(readOnly(ledger), population, { contracts, at, ...judged });
      let stored: Awaited<ReturnType<typeof decide>>;
      try {
        stored = await decide(ledger, shown, { population, action, by, reason, caseHash }, at);
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        throw new CommandFailure(
          error.code === "stale_case"
            ? [
                `${error.message}.`,
                `The case changed since you read it: run stillpoint promote show "${population}" again and decide on the hash it prints.`,
              ]
            : error.message.split("\n"),
        );
      }
      const where =
        stored.action === "keep" ? `at ${stored.to}` : `from ${stored.from} to ${stored.to}`;
      output.out(
        `${DONE[stored.action]} ${stored.population} ${where}, by ${stored.by.name}, on case ${stored.case.hash.slice(0, 12)}.`,
      );
    },
  };
}
