import {
  type AnyContract,
  type Check,
  type CheckContext,
  createCheckContext,
  type Fields,
  findingPaths,
  type RecordedFinding,
  type RunContext,
  type Values,
} from "../contract/index.ts";
import { fieldOf } from "./paths.ts";

/**
 * Runs the contract's checks in written order over a complete offer's parsed values. A gate that
 * reports anything stops the checks after it, since they were written assuming what it guards.
 */
export function contractChecks(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  run: RunContext,
): RecordedFinding[] {
  const context = createCheckContext(contract, run);
  const findings: RecordedFinding[] = [];
  for (const check of contract.checks) {
    const reported = runCheck(check, values, context);
    findings.push(...reported);
    if (check.gate === true && reported.length > 0) break;
  }
  return findings;
}

/**
 * One check's findings as validation records them. A check that throws, returns something other
 * than findings, or reports outside the fields it covers has a bug, and each of those becomes a
 * blocker for it: a quiet pass would let the bug settle work, and a crash would take the whole
 * validation down with it.
 */
function runCheck(
  check: Check,
  values: Readonly<Record<string, unknown>>,
  context: CheckContext,
): RecordedFinding[] {
  const record = (
    severity: RecordedFinding["severity"],
    path: readonly string[],
    message: string,
  ): RecordedFinding => ({
    checkId: check.id,
    checkKind: "contract",
    severity,
    path: [...path],
    message,
    // Only the check's own finding goes back to the agent; a fault is the check's bug, not the
    // agent's to revise.
    ...(severity === "flag" && check.severity === "flag" && check.revise === true
      ? { revise: true as const }
      : {}),
  });
  const fault = (message: string) => record("blocker", check.covers, message);
  const covers = new Set<string>(check.covers);

  try {
    const reported: unknown = check.run(values as Values<Fields>, context);
    if (!Array.isArray(reported)) {
      return [fault(`The check returned ${describe(reported)} instead of a list of findings`)];
    }
    return reported.map((finding: { path: string | readonly string[]; message: string }) => {
      const paths = findingPaths(finding.path);
      const outside = paths.filter((path) => !covers.has(fieldOf(path)));
      if (paths.length === 0 || outside.length > 0) {
        const where = paths.length === 0 ? "no path" : outside.map((p) => `"${p}"`).join(", ");
        return fault(
          `The check reported at ${where}, outside the fields it covers; fix the check or its covers`,
        );
      }
      return record(check.severity, paths, finding.message);
    });
  } catch (error) {
    return [fault(`The check threw: ${error instanceof Error ? error.message : String(error)}`)];
  }
}

function describe(value: unknown): string {
  return value === null ? "null" : typeof value;
}
