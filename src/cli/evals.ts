import { isAbsolute, relative } from "node:path";
import {
  type ExportResult,
  exportCases,
  FilingRefusal,
  fileCase,
  readBacklog,
  type WaitingCase,
} from "../cases/index.ts";
import type { RecordedFinding } from "../contract/index.ts";
import { importFromPath } from "./check.ts";
import { loadContracts } from "./contracts.ts";
import type { HandlerOptions } from "./create.ts";
import { CommandFailure, type Handlers } from "./handlers.ts";

/** The evals commands' handlers: export, backlog and file. */
export function evalsHandlers(
  options: HandlerOptions,
): Pick<Handlers, "evalsExport" | "evalsBacklog" | "evalsFile"> {
  const { output, openLedger, now, importModule = importFromPath } = options;
  const print = (lines: readonly string[]) => {
    for (const line of lines) output.out(line);
  };

  return {
    async evalsExport({ db, contracts: modules }) {
      if (openLedger === undefined) {
        throw new CommandFailure(["stillpoint evals export isn't available here"]);
      }
      const contracts = await loadContracts(modules, importModule);
      const ledger = await openLedger(db);
      const cases = await ledger.cases();
      print(formatExport(problemsOf(() => exportCases(cases, contracts))));
    },

    async evalsBacklog({ contracts: modules }) {
      const contracts = await loadContracts(modules, importModule);
      print(formatBacklog(problemsOf(() => readBacklog(contracts))));
    },

    async evalsFile({ contracts: modules, caseId, as, by, check, fields, note }) {
      if (now === undefined) {
        throw new CommandFailure(["stillpoint evals file isn't available here"]);
      }
      const contracts = await loadContracts(modules, importModule);
      const filed = problemsOf(() =>
        fileCase(contracts, {
          caseId,
          as,
          by,
          fields,
          at: now(),
          ...(check !== undefined && { check }),
          ...(note !== undefined && { note }),
        }),
      );
      const filing = filed.file.filing;
      if (filing === undefined) throw new Error(`${caseId} was written without its filing`);
      const lines: string[] = [];
      if (filing.as === "check_eval") {
        lines.push(
          `Filed ${caseId} as a check eval by ${by}: ${describe(filed.caughtBy, filing.check)}.`,
          `Wrote ${display(filed.path)}. Commit it with the check: it stays as the check's regression test.`,
        );
      } else if (filing.as === "agent_eval") {
        lines.push(
          `Filed ${caseId} as an agent eval by ${by}: the checks were fine, and the agent was wrong.`,
          `Wrote ${display(filed.path)}. Its corrected values join the agent-eval inputs.`,
        );
      } else {
        lines.push(
          `Filed ${caseId} as can't be checked by ${by}: ${filing.fields.join(", ")} stay${filing.fields.length === 1 ? "s" : ""} listed as unchecked.`,
          `Wrote ${display(filed.path)}.`,
        );
      }
      print(lines);
    },
  };
}

/**
 * Runs a case operation, turning a filing it refuses into problems for the person. A malformed
 * case file throws a plain error naming its path, which the entry point prints the same way.
 */
function problemsOf<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (error instanceof FilingRefusal) throw new CommandFailure(error.problems);
    throw error;
  }
}

function formatExport({ written, unchanged, skipped }: ExportResult): string[] {
  const count = written.length + unchanged.length;
  const lines = [
    count === 0
      ? "No labeled cases to export."
      : `Exported ${plural(count, "case")}: ${written.length} written, ${unchanged.length} unchanged.`,
    ...written.map((exported) => `  ${display(exported.path)}`),
  ];
  if (skipped.length > 0) {
    lines.push(`Skipped ${plural(skipped.length, "case")} of contracts not given:`);
    for (const skip of skipped) lines.push(`  ${skip.id}  ${skip.contract}`);
  }
  return lines;
}

function formatBacklog(waiting: readonly WaitingCase[]): string[] {
  if (waiting.length === 0) return ["No corrections wait to be filed."];
  const lines = [
    `${plural(waiting.length, "correction")} wait${waiting.length === 1 ? "s" : ""} to be filed, oldest first.`,
  ];
  for (const { id, file, judgment } of waiting) {
    const labeled = file.case;
    lines.push(
      "",
      `${id}  ${labeled.contract.name} v${labeled.contract.version}  reviewed ${labeled.reviewedAt} by ${labeled.reviewer.name}`,
    );
    for (const change of labeled.changes) {
      const before = change.before === undefined ? "(none)" : JSON.stringify(change.before);
      const note = change.note === undefined ? "" : `  (${change.note})`;
      lines.push(`  ${change.field}: ${before} → ${JSON.stringify(change.after)}${note}`);
    }
    if (judgment.kind === "wrong_but_valid") {
      lines.push(
        "  passed the checks, still wrong: the current checks pass the agent's offer, so it points to a check eval",
      );
    } else if (judgment.kind === "caught") {
      const reasons = [
        ...judgment.objections.map((finding) => describe(finding, finding.checkId)),
        ...judgment.missing.map((field) => `${field} missing`),
      ];
      lines.push(`  caught: the current checks object: ${reasons.join("; ")}`);
    } else {
      lines.push(`  not judged: ${judgment.reason}`);
    }
  }
  lines.push(
    "",
    "File each with: stillpoint evals file <case> <modules...> --as <check_eval|agent_eval|cant_check> --by <name>",
  );
  return lines;
}

function describe(finding: RecordedFinding | undefined, checkId: string): string {
  if (finding === undefined) return `${checkId} fires on it`;
  return `${checkId} fires on it (${finding.severity} at ${finding.path.join(", ")}: ${finding.message})`;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** A path relative to where the command runs when it's inside it, so lines stay short. */
function display(path: string): string {
  const rel = relative(process.cwd(), path);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}
