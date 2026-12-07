import {
  createCheckContext,
  findingPaths,
  type RecordedFinding,
  type Validate,
  type Validation,
} from "stillpoint";

/**
 * A test double for the evals' own tests, not the library's validation: the schema stage,
 * contract checks in order with gates and the covers rule, and the outcome. It runs none of
 * the built-in citation checks, so the toy's golden offers expect none of their findings.
 */
export const fakeValidate: Validate = (contract, offer, run) => {
  const findings: RecordedFinding[] = [];
  const missing: string[] = [];
  const values: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(contract.fields)) {
    const raw = offer.values[name];
    if (raw === undefined) {
      missing.push(name);
      continue;
    }
    const parsed = field.schema.safeParse(raw);
    if (parsed.success) {
      values[name] = parsed.data;
      continue;
    }
    for (const issue of parsed.error.issues) {
      findings.push({
        checkId: "schema",
        checkKind: "builtin",
        severity: "blocker",
        path: [[name, ...issue.path.map(String)].join(".")],
        message: issue.message,
      });
    }
  }

  const unchecked = Object.keys(contract.fields).filter(
    (name) => !contract.checks.some((check) => check.covers.includes(name)),
  );
  const done = (): Validation => ({
    outcome: findings.some((f) => f.severity === "blocker")
      ? "invalid"
      : missing.length > 0
        ? "incomplete"
        : "valid",
    findings,
    missing,
    judged: [],
    unchecked,
  });
  if (findings.length > 0 || missing.length > 0) return done();

  const context = createCheckContext(contract, run);
  for (const check of contract.checks) {
    const reported = check.run(values, context);
    for (const finding of reported) {
      const path = findingPaths(finding.path);
      const stray = path.find((p) => !check.covers.includes(p.split(".")[0] ?? ""));
      if (stray !== undefined) {
        throw new Error(`Check ${check.id} reported ${stray}, outside the fields it covers.`);
      }
      findings.push({
        checkId: check.id,
        checkKind: "contract",
        severity: check.severity,
        path,
        message: finding.message,
      });
    }
    if (check.severity === "blocker" && check.gate === true && reported.length > 0) break;
  }
  return done();
};
