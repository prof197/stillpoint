import {
  BUILTIN_CHECK_IDS,
  type GoldenOffer,
  type Offer,
  type RecordedFinding,
  type Route,
  type RunContext,
  runFromFixture,
  type Validate,
  type Validation,
} from "stillpoint";
import { byCodePoint, type Example, type GoldenCase } from "./load.ts";

export const MIN_GOLDEN_OFFERS = 10;
const ROUTES: readonly Route[] = ["settled", "blocked", "review"];

/**
 * The route `submit` gives a validation at a rung where clean runs settle: blocked on any
 * blocker, or on anything missing when the agent says it's complete; review on any flag, or
 * when the agent submits as is; settled otherwise.
 */
export function routeOf(validation: Validation, submit: GoldenOffer["submit"]): Route {
  const has = (severity: RecordedFinding["severity"]) =>
    validation.findings.some((finding) => finding.severity === severity);
  if (has("blocker") || (validation.missing.length > 0 && submit === "complete")) return "blocked";
  if (has("flag") || submit === "as_is") return "review";
  return "settled";
}

/** One golden offer's run, its validation, and every way the validation differs from it. */
export interface GoldenResult {
  readonly id: string;
  readonly golden: GoldenOffer;
  readonly offer: Offer;
  readonly run: RunContext;
  readonly validation: Validation;
  /** Empty when the golden offer passes; otherwise one readable entry per difference. */
  readonly problems: readonly string[];
}

export async function runGolden(
  example: Example,
  { id, golden }: GoldenCase,
  validate: Validate,
): Promise<GoldenResult> {
  const fixture = example.fixtures.get(golden.fixture);
  if (fixture === undefined) {
    throw new Error(`${example.name} / ${id}: no fixture "${golden.fixture}".`);
  }
  const run = await runFromFixture(example.contract, fixture);
  const offer = offerOf(golden);
  const validation = validate(example.contract, offer, run);
  const problems = goldenProblems(example, golden, validation).map(
    (problem) => `${example.name} / ${id}: ${problem}`,
  );
  return { id, golden, offer, run, validation, problems };
}

/** The golden offer as `validate` takes it: a citation's absent `at` is left out, not undefined. */
export function offerOf(golden: GoldenOffer): Offer {
  const citations = Object.fromEntries(
    Object.entries(golden.offer.citations).map(([path, list]) => [
      path,
      list.map(({ source, at }) => (at === undefined ? { source } : { source, at })),
    ]),
  );
  return { values: golden.offer.values, citations };
}

export function runGoldens(example: Example, validate: Validate): Promise<GoldenResult[]> {
  return Promise.all(example.golden.map((golden) => runGolden(example, golden, validate)));
}

function goldenProblems(example: Example, golden: GoldenOffer, actual: Validation): string[] {
  const { expected } = golden;
  const problems: string[] = [];
  if (actual.outcome !== expected.outcome) {
    problems.push(`outcome: expected ${expected.outcome}, got ${actual.outcome}`);
  }
  const missing = diff([...expected.missing], [...actual.missing]);
  if (missing !== undefined) problems.push(`missing fields differ\n${missing}`);
  const findings = diff(expected.findings.map(findingKey), actual.findings.map(findingKey));
  if (findings !== undefined) problems.push(`findings differ\n${findings}`);
  const route = routeOf(actual, golden.submit);
  if (route !== expected.route) {
    problems.push(`route (submit ${golden.submit}): expected ${expected.route}, got ${route}`);
  }

  const contractChecks = new Set(example.contract.checks.map((check) => check.id));
  for (const finding of actual.findings) {
    const builtin = BUILTIN_CHECK_IDS.has(finding.checkId);
    const kind = builtin ? "builtin" : "contract";
    if (finding.checkKind !== kind) {
      problems.push(`finding ${findingKey(finding)} has kind ${finding.checkKind}, not ${kind}`);
    }
    if (!builtin && !contractChecks.has(finding.checkId)) {
      problems.push(`finding ${findingKey(finding)} names no check of this contract`);
    }
  }
  return problems;
}

/** Ignores order and messages: a finding is its check, severity and path. */
export function findingKey(
  finding: Pick<RecordedFinding, "checkId" | "severity" | "path">,
): string {
  return `${finding.checkId} ${finding.severity} ${finding.path.join(", ")}`;
}

/**
 * Compares two multisets of lines; undefined when they're equal, otherwise the lines only
 * expected, marked `-`, and only actual, marked `+`, sorted so the output is stable.
 */
function diff(expected: string[], actual: string[]): string | undefined {
  const left = [...actual];
  const onlyExpected: string[] = [];
  for (const line of expected) {
    const at = left.indexOf(line);
    if (at === -1) onlyExpected.push(line);
    else left.splice(at, 1);
  }
  if (onlyExpected.length === 0 && left.length === 0) return undefined;
  return [
    ...onlyExpected.sort(byCodePoint).map((line) => `  - expected: ${line}`),
    ...left.sort(byCodePoint).map((line) => `  + actual:   ${line}`),
  ].join("\n");
}

/**
 * What the golden set as a whole must show: enough offers, every route, and every contract
 * check firing somewhere, so no check passes its evals by never being exercised.
 */
export function goldenSetProblems(example: Example, results: readonly GoldenResult[]): string[] {
  const problems: string[] = [];
  if (results.length < MIN_GOLDEN_OFFERS) {
    problems.push(`has ${results.length} golden offers; it needs at least ${MIN_GOLDEN_OFFERS}`);
  }
  const routes = new Set(results.map((result) => result.golden.expected.route));
  for (const route of ROUTES) {
    if (!routes.has(route)) problems.push(`no golden offer is expected to be ${route}`);
  }
  const fired = new Set(
    results.flatMap((result) => result.validation.findings.map((f) => f.checkId)),
  );
  for (const check of example.contract.checks) {
    if (!fired.has(check.id)) problems.push(`check ${check.id} fires on no golden offer`);
  }
  return problems.map((problem) => `${example.name}: ${problem}`);
}
