import { type AnyContract, type CaseFile, judgeCase, readCaseFiles } from "stillpoint";

/** The result of holding one cases folder to the contracts defined beside it. */
export interface FolderResult {
  readonly files: readonly CaseFile[];
  /** One line each, naming the case and, for a check eval, its check. */
  readonly problems: readonly string[];
}

/**
 * Holds every case file in `dir`: each parses and is named for its case, each fills one of the
 * `contracts` defined beside it, and each correction filed as a check eval still has its check
 * fire, as a blocker or a flag, when its offer is judged again under the contract as it stands.
 * That last is what makes a filed check eval the check's regression test: a change that stops
 * the check catching the case fails here, naming both.
 */
export function holdCaseFolder(dir: string, contracts: readonly AnyContract[]): FolderResult {
  let files: CaseFile[];
  try {
    files = readCaseFiles(dir);
  } catch (error) {
    return { files: [], problems: [(error as Error).message] };
  }
  const problems = files.flatMap((file): string[] => {
    const labeled = file.case;
    const id = `${labeled.runId}.${labeled.reviewSeq}`;
    const contract = contracts.find((candidate) => candidate.name === labeled.contract.name);
    if (contract === undefined) {
      return [`${id}: fills ${labeled.contract.name}, which isn't defined beside ${dir}`];
    }
    const filing = file.filing;
    if (filing?.as !== "check_eval") return [];
    const version = `${contract.name} v${contract.version}`;
    let findings: ReturnType<typeof judgeCase>["findings"];
    try {
      findings = judgeCase(contract, labeled).findings;
    } catch {
      return [
        `${id}: filed as a check eval for ${filing.check}, but its input doesn't parse under ${version}`,
      ];
    }
    const fires = findings.some(
      (finding) => finding.checkId === filing.check && finding.severity !== "info",
    );
    return fires
      ? []
      : [
          `${id}: filed as a check eval for ${filing.check}, which no longer catches it under ${version}`,
        ];
  });
  return { files, problems };
}
