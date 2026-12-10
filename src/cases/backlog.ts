import { join } from "node:path";
import type { AnyContract, RecordedFinding } from "../contract/index.ts";
import { casesDirOf } from "./folder.ts";
import { type CaseFile, caseFileName, isWaiting, readCaseFiles } from "./format.ts";
import { judgeCase } from "./score.ts";

/**
 * What the current checks make of a waiting correction's agent offer. `wrong_but_valid` means
 * it passed the checks and was still wrong, so the case points to a check eval: a check that would have caught it. Caught
 * means they already object, so a check changed since the review, or the person overrode it.
 */
export type BacklogJudgment =
  | { readonly kind: "wrong_but_valid" }
  | {
      readonly kind: "caught";
      readonly objections: readonly RecordedFinding[];
      readonly missing: readonly string[];
    }
  /** The case's contract wasn't given, or its input no longer parses under it. */
  | { readonly kind: "unjudged"; readonly reason: string };

/** One correction waiting in the eval backlog. */
export interface WaitingCase {
  /** `<run id>.<review seq>`, as `evals file` takes it. */
  readonly id: string;
  readonly path: string;
  readonly file: CaseFile;
  readonly judgment: BacklogJudgment;
}

/** The cases folders of the given contracts, each once, in the order the contracts came. */
export function casesDirsOf(contracts: readonly AnyContract[]): string[] {
  return [...new Set(contracts.map(casesDirOf))];
}

/**
 * The corrections waiting to be filed in the given contracts' cases folders, oldest review
 * first, each judged again by its contract as it stands now.
 */
export function readBacklog(contracts: readonly AnyContract[]): WaitingCase[] {
  const byName = new Map(contracts.map((contract) => [contract.name, contract]));
  return casesDirsOf(contracts)
    .flatMap((dir) =>
      readCaseFiles(dir)
        .filter(isWaiting)
        .map((file): WaitingCase => {
          const contract = byName.get(file.case.contract.name);
          return {
            id: `${file.case.runId}.${file.case.reviewSeq}`,
            path: join(dir, caseFileName(file.case)),
            file,
            judgment:
              contract === undefined
                ? { kind: "unjudged", reason: `no contract named ${file.case.contract.name}` }
                : judge(contract, file),
          };
        }),
    )
    .sort(
      (a, b) =>
        Date.parse(a.file.case.reviewedAt) - Date.parse(b.file.case.reviewedAt) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

/** The blockers and flags a validation raised: the findings that object. Info doesn't. */
export function objectionsOf(findings: readonly RecordedFinding[]): RecordedFinding[] {
  return findings.filter((finding) => finding.severity !== "info");
}

function judge(contract: AnyContract, file: CaseFile): BacklogJudgment {
  let validation: ReturnType<typeof judgeCase>;
  try {
    validation = judgeCase(contract, file.case);
  } catch {
    // The only way judging throws here is an input the contract's input schema now refuses.
    return {
      kind: "unjudged",
      reason: `its input doesn't parse under ${contract.name} v${contract.version}`,
    };
  }
  const objections = objectionsOf(validation.findings);
  return objections.length === 0 && validation.missing.length === 0
    ? { kind: "wrong_but_valid" }
    : { kind: "caught", objections, missing: validation.missing };
}
