import { join } from "node:path";
import {
  type Fixture,
  type GoldenOffer,
  lookupCallResultSchema,
  type OfferInput,
  type Reason,
  startedRunSchema,
} from "stillpoint";
import { type Example, type GoldenCase, loadExamples } from "../../evals/load.ts";
import { ROOT, type Session } from "./processes.ts";

// The golden offers replayed as an agent would make them: through the run's own lookups, so
// each citation names a source id the loop handed out rather than the fixture's.

export type { Example, GoldenCase };

export const EXAMPLES_DIR = join(ROOT, "examples");

export const examples: readonly Example[] = await loadExamples(EXAMPLES_DIR);

/** Every example's contract module, as `serve` and `correct --contracts` take them. */
export function contractModule(example: Example): string {
  return join(EXAMPLES_DIR, example.name, "contract.ts");
}

export function fixtureOf(example: Example, golden: GoldenOffer): Fixture {
  const fixture = example.fixtures.get(golden.fixture);
  if (fixture === undefined) throw new Error(`${example.name}: no fixture "${golden.fixture}"`);
  return fixture;
}

export function goldenNamed(example: Example, id: string): GoldenOffer {
  const found = example.golden.find((golden) => golden.id === id);
  if (found === undefined) throw new Error(`${example.name}: no golden offer "${id}"`);
  return found.golden;
}

/**
 * Field schemas are part of the offer tool's input, so the MCP SDK refuses an offer whose values
 * fail them before the loop sees it; in process, the same offer reaches validation and gets
 * schema findings instead.
 */
export function failsFieldSchemas(golden: GoldenOffer): boolean {
  return golden.expected.findings.some((finding) => finding.checkId === "schema");
}

/** The first golden offer, by id, that a run can submit over and over and stay blocked. */
export function blockedGolden(example: Example): GoldenCase {
  const found = example.golden.find(
    ({ golden }) => golden.expected.route === "blocked" && !failsFieldSchemas(golden),
  );
  if (found === undefined) throw new Error(`${example.name}: no blocked golden offer`);
  return found;
}

/**
 * Makes each of the fixture's lookup calls through `lookup` and maps the fixture's source id to
 * the one the run recorded.
 */
export async function lookUp(
  fixture: Fixture,
  lookup: (name: string, args: unknown) => Promise<{ readonly sourceId: string }>,
): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const call of fixture.lookups) {
    ids.set(call.source, (await lookup(call.lookup, call.args)).sourceId);
  }
  return ids;
}

/**
 * The golden offer with its citations moved onto the run's source ids. A citation to a source
 * the fixture never recorded keeps its id, so it stays unknown to the run, as the golden intends;
 * supplied text keeps its own id, since the agent names it.
 */
export function offerFor(
  golden: GoldenOffer,
  fixture: Fixture,
  ids: ReadonlyMap<string, string>,
): Required<OfferInput> {
  const citations = Object.fromEntries(
    Object.entries(golden.offer.citations).map(([path, list]) => [
      path,
      list.map(({ source, at }) => ({
        source: ids.get(source) ?? source,
        ...(at === undefined ? {} : { at }),
      })),
    ]),
  );
  return {
    values: golden.offer.values as Required<OfferInput>["values"],
    citations,
    supplied: fixture.supplied.map(({ source, content }) => ({ id: source, text: content })),
  };
}

/** A contract tool's name on a server: the contract's name, two underscores, the tool's. */
export function toolOf(example: Example, name: string): string {
  return `${example.contract.name}__${name}`;
}

/**
 * Starts a run on the golden offer's fixture through a server's tools and makes its lookups, as
 * an agent would; returns the run, the source ids it recorded, and the offer tool's arguments.
 */
export async function startOverTools(session: Session, example: Example, { golden }: GoldenCase) {
  const fixture = fixtureOf(example, golden);
  const { runId } = startedRunSchema.parse(
    await session.expectOk(toolOf(example, "start_run"), { input: fixture.input }),
  );
  const ids = await lookUp(fixture, async (lookup, args) =>
    lookupCallResultSchema.parse(await session.expectOk(toolOf(example, lookup), { runId, args })),
  );
  return { runId, ids, offer: { runId, ...offerFor(golden, fixture, ids) } };
}

/** A finding as the goldens compare them: check, severity and path, not the message. */
export function findingKey(finding: {
  readonly checkId: string;
  readonly severity: string;
  readonly path: readonly string[];
}): string {
  return `${finding.checkId} ${finding.severity} ${finding.path.join(".")}`;
}

/** A reason without its message, so the reasons can be compared as a sorted list. */
export function reasonKey(reason: Reason): string {
  switch (reason.kind) {
    case "blocker":
    case "flag":
      return findingKey(reason.finding);
    case "missing":
      return missingKey(reason.fields);
    case "exhausted":
      return `exhausted ${reason.blockedSubmits} of ${reason.limit}`;
    default:
      return reason.kind;
  }
}

function missingKey(fields: readonly string[]): string {
  return `missing ${[...fields].sort().join(", ")}`;
}

export function reasonKeys(reasons: readonly Reason[]): string[] {
  return reasons.map(reasonKey).sort();
}

/**
 * The reasons a submit of the golden offer gives at assist, where every population starts. A
 * blocked submit names its blockers and gaps; any other names its flags, gaps and an `as_is`
 * submit, and always assist, so a run the goldens call settled waits for a person.
 */
export function expectedReasons(golden: GoldenOffer): string[] {
  const { findings, missing, route } = golden.expected;
  const gaps = missing.length > 0 ? [missingKey(missing)] : [];
  if (route === "blocked") {
    return [...findings.filter((f) => f.severity === "blocker").map(findingKey), ...gaps].sort();
  }
  return [
    ...findings.filter((f) => f.severity === "flag").map(findingKey),
    ...gaps,
    ...(golden.submit === "as_is" ? ["as_is"] : []),
    "assist",
  ].sort();
}
