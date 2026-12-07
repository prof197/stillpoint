import { z } from "zod";
import type { AnyContract } from "./contract.ts";
import type { RunContext, Source } from "./sources.ts";

// File formats for check evals. An example keeps runs under `fixtures/<id>.json` and golden
// offers under `golden/<id>.json`; ids are the file names without `.json`.

export const citationSchema = z.strictObject({
  source: z.string().min(1).describe("The sourceId a lookup returned, or a supplied source's id."),
  // Clients see a lookup's result wrapped beside its sourceId, so agents tend to start the path
  // at the wrapper; the description says where it starts.
  at: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Where in the source the value comes from, as a dotted path that starts inside the lookup\'s result: "donorName" or "lines.2.quantity", not "result.donorName".',
    ),
});

/**
 * One run's context as a fixture: its input, its start, and the lookup calls it made. Results
 * aren't stored; they come from running each lookup over the example's synthetic data, so the
 * data has one copy. A contract with dependencies lists the upstream sources its input was
 * filled from, each with its values as the upstream run gave them; the input holds them too.
 */
export const fixtureSchema = z.strictObject({
  description: z.string().min(1),
  input: z.unknown(),
  startedAt: z.iso.datetime({ offset: true }),
  lookups: z.array(
    z.strictObject({ source: z.string().min(1), lookup: z.string().min(1), args: z.unknown() }),
  ),
  supplied: z.array(z.strictObject({ source: z.string().min(1), content: z.string() })).default([]),
  upstream: z
    .array(
      z.strictObject({
        source: z.string().min(1),
        dependency: z.string().min(1),
        runId: z.string().min(1),
        content: z.unknown(),
      }),
    )
    .default([]),
});
export type Fixture = z.output<typeof fixtureSchema>;

/** What `submit` would return for a validation: the route M2's submit rules must give it. */
export const routeSchema = z.enum(["settled", "blocked", "review"]);
export type Route = z.output<typeof routeSchema>;

export const expectedFindingSchema = z.strictObject({
  checkId: z.string().min(1),
  path: z.array(z.string().min(1)).min(1),
  severity: z.enum(["blocker", "flag", "info"]),
});

/**
 * An offer with the exact validation it must get. The route is the one `submit` gives at a rung
 * where clean runs settle: blocked on any blocker, or a missing field submitted `complete`;
 * review on a flag or an `as_is` submit; settled otherwise. For a contract with a judgment,
 * `answers` stand in for its model's, so the judge is tested without a call; without them the
 * judgment doesn't run.
 */
export const goldenOfferSchema = z.strictObject({
  description: z.string().min(1),
  fixture: z.string().min(1),
  offer: z.strictObject({
    values: z.record(z.string(), z.unknown()),
    citations: z.record(z.string(), z.array(citationSchema)).default({}),
  }),
  submit: z.enum(["complete", "as_is"]).default("complete"),
  answers: z.record(z.string(), z.unknown()).optional(),
  expected: z.strictObject({
    outcome: z.enum(["valid", "invalid", "incomplete"]),
    route: routeSchema,
    findings: z.array(expectedFindingSchema),
    missing: z.array(z.string()).default([]),
  }),
});
export type GoldenOffer = z.output<typeof goldenOfferSchema>;

/**
 * Rebuilds a fixture's run context: validates the input, replays each lookup call over the
 * example's data, and records each result as a source under the fixture's source id.
 */
export async function runFromFixture(contract: AnyContract, fixture: Fixture): Promise<RunContext> {
  const ids = new Set<string>();
  const claim = (id: string) => {
    if (ids.has(id)) throw new Error(`Source id "${id}" is used twice in the fixture.`);
    ids.add(id);
  };
  const sources: Source[] = [];
  for (const call of fixture.lookups) {
    claim(call.source);
    const declared = contract.lookups.find((l) => l.name === call.lookup);
    if (declared === undefined) {
      throw new Error(`Contract "${contract.name}" has no lookup named "${call.lookup}".`);
    }
    const args = declared.input.parse(call.args);
    const content = declared.output.parse(await declared.run(args));
    sources.push({ id: call.source, kind: "lookup", lookup: call.lookup, args, content });
  }
  for (const text of fixture.supplied) {
    claim(text.source);
    sources.push({ id: text.source, kind: "supplied", content: text.content });
  }
  for (const { source, dependency, runId, content } of fixture.upstream) {
    claim(source);
    sources.push({ id: source, kind: "upstream", dependency, runId, content });
  }
  return { input: contract.input.parse(fixture.input), startedAt: fixture.startedAt, sources };
}
