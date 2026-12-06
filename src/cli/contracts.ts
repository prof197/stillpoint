import { type AnyContract, isContract } from "../contract/index.ts";
import type { ImportModule } from "./check.ts";
import { CommandFailure } from "./handlers.ts";

/**
 * Every contract the modules export. One contract exported twice counts once; two contracts
 * with one name are refused, because runs, populations and the lockfile tell contracts apart
 * only by name.
 */
export async function loadContracts(
  modules: readonly string[],
  importModule: ImportModule,
): Promise<AnyContract[]> {
  const problems: string[] = [];
  const byName = new Map<string, { contract: AnyContract; where: string }>();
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
      const where = `${module}#${exportName}`;
      const first = byName.get(value.name);
      if (first === undefined) byName.set(value.name, { contract: value, where });
      else if (first.contract !== value) {
        problems.push(`two contracts are named "${value.name}": ${first.where}, ${where}`);
      }
    }
  }
  if (problems.length === 0 && byName.size === 0) {
    problems.push(`no contract is exported by ${modules.join(", ")}`);
  }
  if (problems.length > 0) throw new CommandFailure(problems);
  return [...byName.values()].map((entry) => entry.contract);
}

/**
 * Every contract the modules export, every version of each: unlike the commands that serve or
 * review, the promotion commands judge earlier versions' runs again, so two versions of one
 * contract are both wanted. Two different contracts claiming one name and version are refused.
 */
export async function loadContractVersions(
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
