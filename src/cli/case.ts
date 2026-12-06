import { type AnyContract, isContract } from "../contract/index.ts";
import { buildCase, caseHash, formatCase } from "../promotion/index.ts";
import { type ImportModule, importFromPath } from "./check.ts";
import type { HandlerOptions } from "./create.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";

/**
 * The `promote show` command's handler. It opens the ledger and reads the clock through the
 * options, so a test fixes the instant the case is read at, and with it the case's hash.
 */
export function caseHandlers(options: HandlerOptions): Pick<Handlers, "promoteShow"> {
  const { openLedger, now, output, importModule = importFromPath } = options;
  return {
    async promoteShow({ db, contracts, population, json }) {
      if (openLedger === undefined || now === undefined) {
        const lacking = [
          ...(openLedger === undefined ? ["a ledger to open"] : []),
          ...(now === undefined ? ["a clock to read"] : []),
        ];
        throw new CommandFailure([
          `stillpoint promote show isn't available here: it needs ${lacking.join(" and ")}`,
        ]);
      }
      const loaded = await loadVersions(contracts, importModule);
      const head = population.split(" ")[0] ?? "";
      if (!loaded.some((contract) => `${contract.name}@${contract.version}` === head)) {
        const given = loaded.map((contract) => `${contract.name}@${contract.version}`);
        throw new CommandFailure([
          `${population} is filled by ${head}, which ${contracts.join(", ")} don't export (they export ${given.join(", ")})`,
        ]);
      }
      const shown = await buildCase(await openLedger(db), population, {
        contracts: loaded,
        at: now(),
      });
      const hash = caseHash(shown);
      const lines = json
        ? JSON.stringify({ hash, case: shown }, null, 2).split("\n")
        : [...formatCase(shown), "", `Case ${hash}`];
      for (const line of lines) output.out(line);
    },
  };
}

/**
 * Every contract the modules export, every version of each: unlike the commands that serve or
 * review, the case judges earlier versions' runs again, so two versions of one contract are
 * both wanted. Two different contracts claiming one name and version are refused.
 */
async function loadVersions(
  modules: readonly string[],
  importModule: ImportModule,
): Promise<AnyContract[]> {
  const problems: string[] = [];
  const byVersion = new Map<string, { contract: AnyContract; where: string }>();
  for (const module of modules) {
    let exports: Record<string, unknown>;
    try {
      exports = await importModule(module);
    } catch (error) {
      problems.push(`${module}: couldn't import it: ${(error as Error).message}`);
      continue;
    }
    for (const [exportName, value] of Object.entries(exports)) {
      if (!isContract(value)) continue;
      const key = `${value.name}@${value.version}`;
      const where = `${module}#${exportName}`;
      const first = byVersion.get(key);
      if (first === undefined) byVersion.set(key, { contract: value, where });
      else if (first.contract !== value) {
        problems.push(`two contracts are ${key}: ${first.where}, ${where}`);
      }
    }
  }
  if (problems.length === 0 && byVersion.size === 0) {
    problems.push(`no contract is exported by ${modules.join(", ")}`);
  }
  if (problems.length > 0) throw new CommandFailure(problems);
  return [...byVersion.values()].map((entry) => entry.contract);
}
