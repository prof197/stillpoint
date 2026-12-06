import { join } from "node:path";
import type { AnyContract } from "../contract/index.ts";
import type { LabeledCase } from "../ledger/index.ts";
import { casesDirOf, readCaseFile, writeCaseFile } from "./folder.ts";
import { type CaseFile, caseFileName } from "./format.ts";

/** One case export wrote, or found already written. */
export interface ExportedCase {
  /** `<run id>.<review seq>`, as `evals file` takes it. */
  readonly id: string;
  readonly contract: string;
  readonly path: string;
}

/** A case export left alone because its contract wasn't among those given. */
export interface SkippedCase {
  readonly id: string;
  readonly contract: string;
}

export interface ExportResult {
  /** Files written or rewritten, in the order the cases came. */
  readonly written: readonly ExportedCase[];
  /** Files that already held their case as it would be written. */
  readonly unchanged: readonly ExportedCase[];
  readonly skipped: readonly SkippedCase[];
}

/**
 * Writes each case of the given contracts to its contract's cases folder, as
 * `<run id>.<review seq>.json`. An existing file keeps its filing, so exporting again never
 * loses a person's decision, and no other file is touched: several ledgers may export into one
 * folder. Cases of contracts not given are reported rather than written, since without the
 * contract there's no folder to put them in. Every existing file is read before any is written,
 * so a refusal leaves the folders as they were.
 */
export function exportCases(
  cases: readonly LabeledCase[],
  contracts: readonly AnyContract[],
): ExportResult {
  const byName = new Map(contracts.map((contract) => [contract.name, contract]));
  const planned: { file: CaseFile; exported: ExportedCase }[] = [];
  const skipped: SkippedCase[] = [];
  for (const labeled of cases) {
    const id = `${labeled.runId}.${labeled.reviewSeq}`;
    const contract = byName.get(labeled.contract.name);
    if (contract === undefined) {
      skipped.push({ id, contract: labeled.contract.name });
      continue;
    }
    const path = join(casesDirOf(contract), caseFileName(labeled));
    const existing = readCaseFile(path);
    if (existing !== undefined && !sameReview(existing.case, labeled)) {
      // A ledger never changes a review once it's recorded, so a different one under the same
      // name is another ledger's run that happens to share the id. Keeping its filing on this
      // case would file a correction no one looked at.
      throw new Error(
        `${path}: holds a different review with the same run id and seq, from another ledger`,
      );
    }
    const filing = existing?.filing;
    planned.push({
      file: { case: labeled, ...(filing && { filing }) },
      exported: { id, contract: contract.name, path },
    });
  }
  const written: ExportedCase[] = [];
  const unchanged: ExportedCase[] = [];
  for (const { file, exported } of planned) {
    (writeCaseFile(exported.path, file) ? written : unchanged).push(exported);
  }
  return { written, unchanged, skipped };
}

/** Whether two cases are one review, compared by what no later derivation could change. */
function sameReview(a: LabeledCase, b: LabeledCase): boolean {
  return (
    a.runId === b.runId &&
    a.reviewSeq === b.reviewSeq &&
    a.contract.name === b.contract.name &&
    a.startedAt === b.startedAt &&
    a.reviewedAt === b.reviewedAt &&
    a.action === b.action
  );
}
