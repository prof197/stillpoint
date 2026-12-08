import { writeFile } from "node:fs/promises";
import {
  type CachedAnswers,
  cachedAnswersSchema,
  canonicalJson,
  type JudgmentRequest,
  type JudgmentSource,
  judgmentRequest,
  runFromFixture,
} from "stillpoint";
import { type Example, fixtureOf } from "./goldens.ts";

// The judgment's answers for the scripted fulfillers and clients, taken from the golden offers
// rather than a model, so each golden offer routes over the tools as the evals say it does.

/**
 * Answers that raise no finding: yes to every yes-or-no question, a choice's first option, and a
 * scale's top level. Each judged example words its questions so that yes is the good answer,
 * lists a harmless choice first and puts its best level at the top of a scale; judgment.test.ts
 * holds every golden offer to it.
 */
export function passingAnswers(request: Pick<JudgmentRequest, "questions">) {
  return Object.fromEntries(
    request.questions.map(({ id, answer }) => {
      if (!Array.isArray(answer.enum)) return [id, true];
      // A scale's levels come as an integer enum, lowest first.
      return [id, answer.type === "integer" ? answer.enum.at(-1) : (answer.enum[0] as unknown)];
    }),
  );
}

/**
 * Each golden offer's answers by its request key: the answers it carries, or passing answers
 * for one without, so it keeps the route its checks give it. The key hashes the judged values
 * and the sources they cite but no source id, so a run citing the ids its loop handed out finds
 * the same answers. Two golden offers that ask the same request but want different answers are
 * refused, since one key could give only one of them its route.
 */
export async function goldenAnswers(examples: readonly Example[]): Promise<CachedAnswers[]> {
  const byKey = new Map<string, { id: string; entry: CachedAnswers }>();
  for (const example of examples) {
    const { contract } = example;
    if (contract.judgment === undefined) continue;
    for (const { id, golden } of example.golden) {
      const run = await runFromFixture(contract, fixtureOf(example, golden));
      const request = judgmentRequest(contract, golden.offer, run);
      const answers = golden.answers ?? passingAnswers(request);
      const earlier = byKey.get(request.key);
      if (earlier === undefined) {
        const entry = cachedAnswersSchema.parse({
          key: request.key,
          model: request.model,
          answers,
          costUsd: 0,
          at: "2026-01-01T09:00:00Z",
        });
        byKey.set(request.key, { id, entry });
      } else if (canonicalJson(earlier.entry.answers) !== canonicalJson(answers)) {
        throw new Error(
          `${example.name}: golden offers ${earlier.id} and ${id} ask the same judgment request but want different answers; make their judged values differ`,
        );
      }
    }
  }
  return [...byKey.values()].map(({ entry }) => entry);
}

/** A source that answers from the golden offers, and any other request with passing answers. */
export async function goldenJudgment(examples: readonly Example[]): Promise<JudgmentSource> {
  const byKey = new Map((await goldenAnswers(examples)).map((entry) => [entry.key, entry]));
  return async (request) => ({
    ok: true,
    answers: byKey.get(request.key)?.answers ?? passingAnswers(request),
    cached: true,
    costUsd: 0,
  });
}

/** The golden answers as an answer cache file, one entry per line, for `serve --answers`. */
export async function writeGoldenAnswers(examples: readonly Example[], file: string) {
  const entries = await goldenAnswers(examples);
  await writeFile(file, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
}
