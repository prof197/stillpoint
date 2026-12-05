import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Validate } from "stillpoint";
import { describe, expect, it } from "vitest";
import { type BreakOneFieldResult, breakOneField } from "./break-one-field.ts";
import { coverageReport } from "./coverage.ts";
import { type GoldenResult, goldenSetProblems, runGoldens } from "./golden.ts";
import { type Example, loadExamples } from "./load.ts";

export interface EvalOptions {
  /** The folder whose subfolders are examples. */
  readonly root: string | URL;
  readonly validate: Validate;
  /** Where each contract's coverage report is committed, as `<contract name>.md`. */
  readonly coverageDir: string | URL;
}

// Generous next to the few seconds the proof takes, so a slow CI machine doesn't flake it.
const PROOF_TIMEOUT_MS = 120_000;

/**
 * Registers the check evals for every example under `root` as Vitest tests. Call it with
 * top-level await, since the examples are found before the tests are declared.
 */
export async function describeEvals(options: EvalOptions): Promise<void> {
  const examples = await loadExamples(options.root);
  for (const example of examples) describeExample(example, options);
}

function describeExample(example: Example, { validate, coverageDir }: EvalOptions): void {
  // Tests share one golden run and one proof per example rather than each recomputing them.
  let golden: Promise<GoldenResult[]> | undefined;
  const goldenResults = () => {
    golden ??= runGoldens(example, validate);
    return golden;
  };
  let proof: Promise<BreakOneFieldResult> | undefined;
  const proofResult = () => {
    proof ??= goldenResults().then((results) => breakOneField(example, results, validate));
    return proof;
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

    it(
      "break-one-field proves every covers claim",
      async () => {
        expect((await proofResult()).problems.join("\n")).toBe("");
      },
      PROOF_TIMEOUT_MS,
    );

    // Vitest writes a missing or changed report only when asked (-u), and never in CI, so CI
    // fails when the committed copy no longer matches what the evals find.
    it(
      "matches its committed coverage report",
      async () => {
        const [first] = await goldenResults();
        const unchecked = first?.validation.unchecked ?? [];
        const routes = example.golden.map(({ golden }) => golden.expected.route);
        const report = coverageReport(example.contract, await proofResult(), unchecked, routes);
        const dir = typeof coverageDir === "string" ? coverageDir : fileURLToPath(coverageDir);
        await expect(report).toMatchFileSnapshot(join(dir, `${example.contract.name}.md`));
      },
      PROOF_TIMEOUT_MS,
    );
  });
}
