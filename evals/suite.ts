import type { Validate } from "stillpoint";
import { describe, expect, it } from "vitest";
import { type GoldenResult, goldenSetProblems, runGoldens } from "./golden.ts";
import { type Example, loadExamples } from "./load.ts";

export interface EvalOptions {
  /** The folder whose subfolders are examples. */
  readonly root: string | URL;
  readonly validate: Validate;
}

/**
 * Registers the check evals for every example under `root` as Vitest tests. Call it with
 * top-level await, since the examples are found before the tests are declared.
 */
export async function describeEvals(options: EvalOptions): Promise<void> {
  const examples = await loadExamples(options.root);
  for (const example of examples) describeExample(example, options);
}

function describeExample(example: Example, { validate }: EvalOptions): void {
  // Each test reads the same golden runs; validating once keeps the suite quick.
  let golden: Promise<GoldenResult[]> | undefined;
  const goldenResults = () => {
    golden ??= runGoldens(example, validate);
    return golden;
  };

  describe(`example ${example.name}`, () => {
    it.each(example.golden.map(({ id }) => id))(
      "golden offer %s gets its expected validation",
      async (id) => {
        const result = (await goldenResults()).find((r) => r.id === id);
        expect(result?.problems.join("\n\n")).toBe("");
      },
    );

    it("has enough golden offers, every route, and every contract check firing", async () => {
      expect(goldenSetProblems(example, await goldenResults()).join("\n")).toBe("");
    });
  });
}
