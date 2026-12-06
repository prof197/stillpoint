import { join } from "node:path";
import type { AnyContract, RecordedFinding } from "../contract/index.ts";
import { casesDirsOf, objectionsOf } from "./backlog.ts";
import { readCaseFile, writeCaseFile } from "./folder.ts";
import { type CaseFile, caseFileName, type Filing, filingSchema, isWaiting } from "./format.ts";
import { judgeCase } from "./score.ts";

// A run id as the committed ledger names files, then the seq; it never leaves the folder.
const CASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*\.[1-9][0-9]*$/;

/** A person's decision on where one waiting correction goes. */
export interface FilingRequest {
  /** `<run id>.<review seq>`. */
  readonly caseId: string;
  readonly as: Filing["as"];
  /** The person filing it; a filing is always a person's. */
  readonly by: string;
  /** For a check eval: the contract check that catches the case. */
  readonly check?: string;
  /** For "can't be checked": the corrected fields no check can judge. */
  readonly fields: readonly string[];
  readonly note?: string;
  /** ISO 8601, with its offset. */
  readonly at: string;
}

export interface FiledCase {
  readonly path: string;
  readonly file: CaseFile;
  /** For a check eval, what the check found on the case's offer when it was filed. */
  readonly caughtBy?: RecordedFinding;
}

/** Why a case can't be filed as asked; each problem is one line for the person to act on. */
export class FilingRefusal extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "FilingRefusal";
    this.problems = problems;
  }
}

/**
 * Files one waiting correction in its cases folder and rewrites the file with the filing.
 *
 * A check eval must name a check of the contract as it stands that fires, as a blocker or a
 * flag, on the case's offer judged again: the filing is the claim that this check catches it,
 * and holding it at filing time is what lets the case stay as the check's regression test.
 * "Can't be checked" must name fields the correction changed, since those are the fields it
 * shows no check could judge; naming any other field would record a claim the case gives no
 * evidence for.
 */
export function fileCase(contracts: readonly AnyContract[], request: FilingRequest): FiledCase {
  const refuse = (...problems: string[]): never => {
    throw new FilingRefusal(problems);
  };
  if (!CASE_ID.test(request.caseId)) {
    refuse(`${request.caseId} isn't a case id: a run id and a review seq, as <run>.<seq>`);
  }
  if (request.as !== "check_eval" && request.check !== undefined) {
    refuse(`--check is for a check eval, not ${request.as}`);
  }
  if (request.as !== "cant_check" && request.fields.length > 0) {
    refuse(`--fields is for can't be checked, not ${request.as}`);
  }

  const { path, file } = findCase(contracts, request.caseId);
  const labeled = file.case;
  if (!isWaiting(file)) {
    if (file.filing !== undefined) {
      refuse(
        `${request.caseId} was filed already, as ${file.filing.as} by ${file.filing.by.name} at ${file.filing.at}`,
      );
    }
    refuse(
      labeled.action === "correct"
        ? `${request.caseId} isn't waiting: its correction changed no field the agent offered`
        : `${request.caseId} isn't waiting: it's ${labeled.action === "approve" ? "an approval" : "a reject"}, not a correction`,
    );
  }
  const contract = contracts.find((candidate) => candidate.name === labeled.contract.name);
  if (contract === undefined) {
    return refuse(
      `${request.caseId} fills ${labeled.contract.name}, which no module given exports`,
    );
  }

  const base = {
    by: { kind: "person" as const, name: request.by },
    at: request.at,
    ...(request.note !== undefined && { note: request.note }),
  };
  let filing: Filing;
  let caughtBy: RecordedFinding | undefined;
  if (request.as === "check_eval") {
    const check = request.check ?? refuse("A check eval needs --check: the check that catches it");
    caughtBy = checkThatCatches(contract, file, check, refuse);
    filing = { as: "check_eval", check, ...base };
  } else if (request.as === "cant_check") {
    filing = {
      as: "cant_check",
      fields: uncheckable(contract, file, request.fields, refuse),
      ...base,
    };
  } else {
    filing = { as: "agent_eval", ...base };
  }

  const parsed = filingSchema.safeParse(filing);
  if (!parsed.success) {
    return refuse(
      ...parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
    );
  }
  const filed: CaseFile = { case: labeled, filing: parsed.data };
  writeCaseFile(path, filed);
  return { path, file: filed, ...(caughtBy && { caughtBy }) };
}

/** The case file named `<id>.json` in exactly one of the contracts' cases folders. */
function findCase(
  contracts: readonly AnyContract[],
  caseId: string,
): { path: string; file: CaseFile } {
  const dirs = casesDirsOf(contracts);
  const found = dirs.flatMap((dir) => {
    const path = join(dir, `${caseId}.json`);
    const file = readCaseFile(path);
    if (file === undefined) return [];
    if (caseFileName(file.case) !== `${caseId}.json`) {
      throw new FilingRefusal([`${path}: holds case ${caseFileName(file.case)}, not its name's`]);
    }
    return [{ path, file }];
  });
  const [first, ...more] = found;
  if (first === undefined) {
    throw new FilingRefusal([
      `No case ${caseId} in ${dirs.join(", ")}; export it first with stillpoint evals export`,
    ]);
  }
  if (more.length > 0) {
    throw new FilingRefusal([
      `Case ${caseId} is in more than one folder: ${found.map((f) => f.path).join(", ")}`,
    ]);
  }
  return first;
}

function checkThatCatches(
  contract: AnyContract,
  file: CaseFile,
  check: string,
  refuse: (...problems: string[]) => never,
): RecordedFinding {
  const version = `${contract.name} v${contract.version}`;
  if (!contract.checks.some((candidate) => candidate.id === check)) {
    refuse(
      `${check} isn't a check of ${version}. Add the check that catches this case, and raise the contract's version, before filing it as a check eval.`,
    );
  }
  let findings: readonly RecordedFinding[];
  try {
    findings = judgeCase(contract, file.case).findings;
  } catch {
    return refuse(`The case's input doesn't parse under ${version}, so no check can judge it`);
  }
  const fired = objectionsOf(findings).find((finding) => finding.checkId === check);
  return (
    fired ??
    refuse(
      `${check} doesn't fire on this case's offer under ${version}. Change it to catch the case, and raise the contract's version, before filing it as a check eval.`,
    )
  );
}

function uncheckable(
  contract: AnyContract,
  file: CaseFile,
  fields: readonly string[],
  refuse: (...problems: string[]) => never,
): string[] {
  if (fields.length === 0) {
    refuse("Can't be checked needs --fields: the corrected fields no check can judge");
  }
  const problems = fields.flatMap((field) => {
    if (!Object.hasOwn(contract.fields, field)) {
      return [`${field} isn't a field of ${contract.name} v${contract.version}`];
    }
    if (!file.case.changedFields.includes(field)) {
      return [
        `${field} wasn't changed by this correction, which changed ${file.case.changedFields.join(", ")}`,
      ];
    }
    return [];
  });
  if (problems.length > 0) refuse(...problems);
  return [...new Set(fields)];
}
