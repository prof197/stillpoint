import { z } from "zod";
import type { recordedFindingSchema } from "../ledger/index.ts";
import type { verdictSchema } from "../loop/index.ts";
import { CommandFailure } from "./handlers.ts";

type RecordedFinding = z.output<typeof recordedFindingSchema>;
type Verdict = z.output<typeof verdictSchema>;

/** How `--verdict` is written, for the commands' help. */
export const VERDICT_SYNTAX = "<check[@path]=right|wrong...>";

export const VERDICT_HELP =
  "A verdict on a flag you clear: right if the check was right to flag it, wrong if not. " +
  "Name the check (total_is_round=wrong), and add the path when it flagged more than one " +
  "(qty_sane@lines.0.qty=right); a flag at several paths takes any one of them.";

/**
 * One `--verdict` as written. Check ids are lower snake case and a path is field names and list
 * indexes joined by dots, so neither can hold the `@` or `=` that separate them. A flag at
 * several paths is named by any one of them.
 */
export const verdictArgSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_]*(@[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*)?=(right|wrong)$/,
    "expected check=right, check=wrong, or check@path=right|wrong",
  )
  .transform((arg) => {
    const [target = "", verdict] = arg.split("=");
    const [checkId = "", path] = target.split("@");
    return {
      checkId,
      path,
      verdict: verdict === "right" ? ("right" as const) : ("wrong" as const),
    };
  });

/**
 * The verdicts as the review API takes them, each matched to a flag on the offer the person
 * cleared. A check named without a path takes the path of its one flag; naming a flag the offer
 * doesn't carry, or one flag twice, is refused, so a typo can't become a labeled case.
 */
export function resolveVerdicts(
  args: readonly string[],
  findings: readonly RecordedFinding[],
): Verdict[] {
  const flags = findings.filter((finding) => finding.severity === "flag");
  const listed = flags.map((flag) => `${flag.checkId}@${flag.path.join(", ")}`);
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
    const { checkId, path, verdict } = parsed.data;
    const matches = flags.filter(
      (flag) => flag.checkId === checkId && (path === undefined || flag.path.includes(path)),
    );
    const [match] = matches;
    if (match === undefined) {
      problems.push(`--verdict ${arg}: the offer has no such flag; ${onOffer}`);
      continue;
    }
    if (matches.length > 1) {
      const paths = matches.map((flag) => flag.path.join(", ")).join("; ");
      problems.push(`--verdict ${arg}: ${checkId} flagged ${paths}; add @path to name one`);
      continue;
    }
    const key = `${checkId}@${match.path.join(", ")}`;
    if (seen.has(key)) {
      problems.push(`--verdict ${arg}: ${key} already has a verdict`);
      continue;
    }
    seen.add(key);
    verdicts.push({ checkId, path: [...match.path], verdict });
  }

  if (problems.length > 0) throw new CommandFailure(problems);
  return verdicts;
}
