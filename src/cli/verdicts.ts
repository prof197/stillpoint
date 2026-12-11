import { z } from "zod";
import type { recordedFindingSchema } from "../ledger/index.ts";
import type { verdictSchema } from "../loop/index.ts";
import { CommandFailure } from "./handlers.ts";

type RecordedFinding = z.output<typeof recordedFindingSchema>;
type Verdict = z.output<typeof verdictSchema>;

/** How `--verdict` is written, for the commands' help. */
export const VERDICT_SYNTAX = "<check[:questions][@path]=right|wrong...>";

export const VERDICT_HELP =
  "A verdict on a flag you clear: right if the check was right to flag it, wrong if not. " +
  "Name the check (total_is_round=wrong), and add the path when it flagged more than one " +
  "(qty_sane@lines.0.qty=right); a flag at several paths takes any one of them. A judgment " +
  "flag is named judgment, with the questions it rests on when several share a path " +
  "(judgment:warmth@letter=wrong, judgment:warmth,namesDonor=right).";

const ID = "[A-Za-z_][A-Za-z0-9_]*";

/**
 * One `--verdict` as written. Check ids are lower camel or snake case, question ids are identifiers, and
 * a path is field names and list indexes joined by dots, so none can hold the `:`, `,`, `@` or
 * `=` that separate them. A flag at several paths is named by any one of them.
 */
export const verdictArgSchema = z
  .string()
  .regex(
    new RegExp(
      `^[a-z][A-Za-z0-9_]*(:${ID}(,${ID})*)?(@[A-Za-z0-9_]+(\\.[A-Za-z0-9_]+)*)?=(right|wrong)$`,
    ),
    "expected check=right|wrong, check@path=right|wrong, or judgment:question[,question][@path]=right|wrong",
  )
  .transform((arg) => {
    const [target = "", verdict] = arg.split("=");
    const [named = "", path] = target.split("@");
    const [checkId = "", questions] = named.split(":");
    return {
      checkId,
      path,
      ...(questions === undefined ? {} : { questions: questions.split(",") }),
      verdict: verdict === "right" ? ("right" as const) : ("wrong" as const),
    };
  });

/**
 * The verdicts as the review API takes them, each matched to a flag on the offer the person
 * cleared, the judgment's included. A check named without a path takes the path of its one
 * flag, and a judgment named without questions the questions of its one flag there; naming a
 * flag the offer doesn't carry, or one flag twice, is refused, so a typo can't become a labeled
 * case.
 */
export function resolveVerdicts(
  args: readonly string[],
  findings: readonly RecordedFinding[],
): Verdict[] {
  const flags = findings.filter((finding) => finding.severity === "flag");
  const listed = flags.map(flagName);
  const onOffer = listed.length === 0 ? "it has none" : `its flags are ${listed.join("; ")}`;
  const problems: string[] = [];
  const verdicts: Verdict[] = [];
  const seen = new Set<string>();

  for (const arg of args) {
    const parsed = verdictArgSchema.safeParse(arg);
    if (!parsed.success) {
      problems.push(`--verdict ${arg}: ${parsed.error.issues[0]?.message}`);
      continue;
    }
    const { checkId, path, questions, verdict } = parsed.data;
    const matches = flags.filter(
      (flag) =>
        flag.checkId === checkId &&
        (path === undefined || flag.path.includes(path)) &&
        (questions === undefined || sameQuestions(flag.questions ?? [], questions)),
    );
    const [match] = matches;
    if (match === undefined) {
      problems.push(`--verdict ${arg}: the offer has no such flag; ${onOffer}`);
      continue;
    }
    if (matches.length > 1) {
      const paths = matches.map((flag) => flag.path.join(", "));
      // Flags at one path differ only by their questions, and those are what name one.
      const byQuestions = new Set(paths).size < matches.length;
      problems.push(
        byQuestions
          ? `--verdict ${arg}: ${checkId} flagged ${matches.map(flagName).join("; ")}; add :questions to name one`
          : `--verdict ${arg}: ${checkId} flagged ${paths.join("; ")}; add @path to name one`,
      );
      continue;
    }
    const key = flagName(match);
    if (seen.has(key)) {
      problems.push(`--verdict ${arg}: ${key} already has a verdict`);
      continue;
    }
    seen.add(key);
    verdicts.push({
      checkId,
      path: [...match.path],
      ...(match.questions === undefined ? {} : { questions: [...match.questions] }),
      verdict,
    });
  }

  if (problems.length > 0) throw new CommandFailure(problems);
  return verdicts;
}

/** A flag as `--verdict` names it, its questions included when it rests on some. */
function flagName(flag: RecordedFinding): string {
  const questions = flag.questions === undefined ? "" : `:${flag.questions.join(",")}`;
  return `${flag.checkId}${questions}@${flag.path.join(", ")}`;
}

function sameQuestions(a: readonly string[], b: readonly string[]): boolean {
  const named = new Set(b);
  return a.length === named.size && a.every((id) => named.has(id));
}
