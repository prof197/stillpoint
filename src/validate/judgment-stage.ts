import {
  type AnyContract,
  findingPaths,
  JUDGMENT_CHECK_ID,
  judgedFields,
  type Questions,
  type RecordedFinding,
} from "../contract/index.ts";
import { fieldOf } from "./paths.ts";

/**
 * The judgment's findings over a complete offer's parsed values and the answers recorded for it.
 * Anything wrong on the way, answers that don't parse or a judge that throws, reports outside
 * its questions or claims a blocker, becomes a flag on the judged fields: a model's answers can
 * send work to a person but never refuse it, and a quiet pass would let a broken judgment settle
 * work unread.
 */
export function judgmentStage(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  answers: Readonly<Record<string, unknown>>,
): RecordedFinding[] {
  const judgment = contract.judgment;
  if (judgment === undefined) return [];
  const questions: Questions = judgment.questions;
  const record = (
    severity: "flag" | "info",
    named: readonly string[],
    path: readonly string[],
    message: string,
  ): RecordedFinding => {
    const revise =
      severity === "flag" &&
      named.length > 0 &&
      named.every((id) => questions[id]?.revise === true);
    return {
      checkId: JUDGMENT_CHECK_ID,
      checkKind: "judgment",
      severity,
      path: [...path],
      message,
      ...(named.length > 0 ? { questions: [...named] } : {}),
      ...(revise ? { revise: true as const } : {}),
    };
  };
  const judged = judgedFields(contract);
  // In contract order, so a finding's paths don't depend on how the judge listed its questions.
  const coveredBy = (ids: readonly string[]) => {
    const covered = new Set(ids.flatMap((id) => questions[id]?.covers ?? []));
    return judged.filter((field) => covered.has(field));
  };
  // A fault rests on no question's answer, so it counts toward no question's agreement.
  const fault = (message: string, named: readonly string[] = []) =>
    record("flag", [], named.length > 0 ? coveredBy(named) : judged, message);

  const parsed: Record<string, unknown> = {};
  for (const [id, question] of Object.entries(questions)) {
    const answer = question.answer.safeParse(answers[id]);
    if (!answer.success) {
      return [
        fault(`The judgment's answer to "${id}" didn't parse: ${answer.error.message}`, [id]),
      ];
    }
    parsed[id] = answer.data;
  }

  try {
    const reported: unknown = judgment.judge(parsed as never, values as never);
    if (!Array.isArray(reported)) {
      return [fault("The judge returned something other than a list of findings")];
    }
    return reported.map((finding: Record<string, unknown>) => {
      const severity = finding.severity;
      if (severity !== "flag" && severity !== "info") {
        return fault(`The judge reported a ${String(severity)}; a judgment reports flags or info`);
      }
      const named = Array.isArray(finding.questions) ? (finding.questions as unknown[]) : [];
      const unknown = named.filter((id) => typeof id !== "string" || !Object.hasOwn(questions, id));
      if (named.length === 0 || unknown.length > 0) {
        return fault(
          named.length === 0
            ? "The judge reported a finding that names no question"
            : `The judge named ${unknown.map((id) => `"${String(id)}"`).join(", ")}, not one of its questions`,
        );
      }
      const ids = named as string[];
      const paths = findingPaths(finding.path as string | readonly string[]);
      const covers = new Set(coveredBy(ids));
      const outside = paths.filter((path) => !covers.has(fieldOf(path)));
      if (paths.length === 0 || outside.length > 0) {
        const where = paths.length === 0 ? "no path" : outside.map((p) => `"${p}"`).join(", ");
        return fault(
          `The judge reported at ${where}, outside the fields its questions cover; fix the judge or the questions' covers`,
          ids,
        );
      }
      return record(severity, ids, paths, String(finding.message));
    });
  } catch (error) {
    return [fault(`The judge threw: ${error instanceof Error ? error.message : String(error)}`)];
  }
}
