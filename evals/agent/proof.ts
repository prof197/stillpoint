import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentEvalInput,
  type AnyContract,
  type Citation,
  createLoop,
  type JudgmentSource,
  MemoryLedger,
  type Source,
} from "stillpoint";
import { z } from "zod";
import { NO_SUBMIT_JUDGMENT } from "./judgment.ts";
import { citeValues, offerable, sourcesOf } from "./reviewer.ts";

/**
 * Test helpers that need no provider: an honest offer for an input, proven against the data, and
 * a temporary folder. No test reaches the network; the setup file fails any that tries.
 */

type Values = AgentEvalInput["right"];

/** A temporary folder, removed by the returned function. */
export function tempDir(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-"));
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A run's input with its lookups made and the right values cited, as an honest agent would. */
export interface ProvenOffer {
  /** Each lookup the contract has, with the arguments the input gives it. */
  readonly calls: readonly { readonly name: string; readonly args: Values }[];
  readonly offer: { values: Values; citations: Record<string, Citation[]> };
  /** What `validate` judges the offer against: the recorded sources and the run's start. */
  readonly run: { input: unknown; startedAt: string; sources: readonly Source[] };
}

/**
 * Makes every lookup for the input in a scratch run and cites the input's right values, with any
 * `extra` values, to the results, the way the reviewer does. Source ids are numbered per run, so
 * a run that makes the same calls in the same order can cite them as they are.
 */
export async function provenOffer(
  contract: AnyContract,
  input: AgentEvalInput,
  extra: Values = {},
): Promise<ProvenOffer> {
  const startedAt = "2026-12-01T09:00:00Z";
  const loop = createLoop({
    ledger: new MemoryLedger(),
    contracts: [contract],
    judgment: NO_SUBMIT_JUDGMENT,
    now: () => startedAt,
    newRunId: () => "proof",
  });
  const started = await loop.startRun(contract.name, input.input);
  const given = input.input as Values;
  const calls = contract.lookups.map((lookup) => {
    const schema = z.toJSONSchema(lookup.input, { io: "input" }) as { properties?: object };
    const args: Values = {};
    for (const name of Object.keys(schema.properties ?? {})) {
      const value = given[name];
      if (value !== undefined) args[name] = value;
    }
    return { name: lookup.name, args };
  });
  for (const call of calls) await loop.lookup(started.runId, call.name, call.args);
  const sources = sourcesOf((await loop.show(started.runId)).history);
  const values = { ...offerable(input.right, input.match), ...extra } as Values;
  return {
    calls,
    offer: { values, citations: citeValues(contract, values, sources) },
    run: { input: contract.input.parse(input.input), startedAt, sources },
  };
}

/**
 * Answers every judgment with no finding: yes to each yes-or-no question and an enum's first
 * choice, which the donor letter's questions make the good answers. A test that wants its run's
 * route to rest on the checks alone gives its loop this.
 */
export const passingJudgment: JudgmentSource = async (request) => ({
  ok: true,
  answers: Object.fromEntries(
    request.questions.map(({ id, answer }) => [
      id,
      Array.isArray(answer.enum) ? (answer.enum[0] as unknown) : true,
    ]),
  ),
  cached: true,
  costUsd: 0,
});
