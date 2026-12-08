import { type AnyContract, answersAgree } from "../../contract/index.ts";
import type { StoredEvent } from "../../ledger/index.ts";
import { type AnswersLookup, runAnswers } from "../agreement.ts";

/** A question every answered run gave the same answer to, and those runs. */
export interface UnvaryingAnswer {
  readonly question: string;
  readonly answer: boolean | string | number;
  readonly runIds: readonly string[];
}

/**
 * The judgment's questions whose answers were all the same across at least `minRuns` runs. A
 * run counts once, by the answers it counts by for agreement (`runAnswers`), so this reads the
 * same answers agreement does, a committed cache's included. An answer the question's schema
 * doesn't take isn't read: it says nothing about whether the question tells work apart. Answers
 * are compared exactly, a scale's too: two levels within its tolerance still differ, and a
 * question that never strays outside one level isn't one that never varies.
 */
export function unvaryingAnswers(
  contract: AnyContract,
  runs: readonly { readonly runId: string; readonly events: readonly StoredEvent[] }[],
  answers: AnswersLookup,
  minRuns: number,
): UnvaryingAnswer[] {
  const questions = Object.entries(contract.judgment?.questions ?? {});
  if (questions.length === 0) return [];
  const read = runs.flatMap(({ runId, events }) => {
    const found = runAnswers(contract, events, answers);
    return found === undefined ? [] : [{ runId, answers: found }];
  });
  return questions.flatMap(([id, question]): UnvaryingAnswer[] => {
    const given = read.flatMap(({ runId, answers: found }) => {
      if (!Object.hasOwn(found, id)) return [];
      const parsed = question.answer.safeParse(found[id]);
      return parsed.success ? [{ runId, answer: parsed.data }] : [];
    });
    const [first] = given;
    if (first === undefined || given.length < minRuns) return [];
    if (given.some(({ answer }) => !answersAgree(question.answer, first.answer, answer))) {
      return [];
    }
    return [{ question: id, answer: first.answer, runIds: given.map(({ runId }) => runId) }];
  });
}
