import { existsSync, readFileSync } from "node:fs";
import { readCacheFile } from "../judgment/index.ts";
import { type AnswersLookup, type BlindLabels, blindLabelsSchema } from "../stats/index.ts";
import { CommandFailure } from "./handlers.ts";

/** The answer cache serve keeps, and the blind label file read when no other is named. */
export const DEFAULT_ANSWERS = "stillpoint-answers.jsonl";
export const DEFAULT_LABELS = "stillpoint-labels.json";

export const ANSWERS_HELP = `A judgment answer cache (JSONL), for runs whose answers the ledger doesn't hold. Default: ${DEFAULT_ANSWERS}, when it exists.`;
export const LABELS_HELP = `People's blind answer files, each shown as its own agreement row, never pooled with reviews. Default: ${DEFAULT_LABELS}, when it exists.`;

/** What `--answers` and `--labels` name: a judgment answer cache and people's blind label files. */
export interface JudgedFiles {
  readonly answers?: string | undefined;
  readonly labels?: readonly string[] | undefined;
}

/** The answers and labels stats and the promotion case read beside the ledger's own. */
export interface JudgedInputs {
  readonly answers?: AnswersLookup;
  readonly blindLabels?: readonly BlindLabels[];
}

/**
 * Reads the files the flags name, or the default files when a flag isn't given, so promote show
 * and a decision read the same inputs without anyone passing them. A named file that's missing
 * is refused rather than read as empty: a mistyped path would otherwise leave runs unanswered
 * and a case quietly different. A missing default is read as none, since most projects keep no
 * blind labels, and many no judgment.
 */
export function readJudgedFiles(
  named: JudgedFiles,
  defaults: { readonly answers: string; readonly labels: string } = {
    answers: DEFAULT_ANSWERS,
    labels: DEFAULT_LABELS,
  },
): JudgedInputs {
  const problems: string[] = [];
  const missing = (path: string, flag: string) => {
    if (existsSync(path)) return false;
    problems.push(`${flag} ${path}: no such file`);
    return true;
  };
  const answers = named.answers ?? (existsSync(defaults.answers) ? defaults.answers : undefined);
  const labels = named.labels ?? (existsSync(defaults.labels) ? [defaults.labels] : []);

  let lookup: AnswersLookup | undefined;
  if (answers !== undefined && !missing(answers, "--answers")) {
    try {
      const cached = readCacheFile(answers);
      lookup = (key) => cached.get(key)?.answers;
    } catch (error) {
      problems.push(`--answers ${(error as Error).message}`);
    }
  }

  const blindLabels: BlindLabels[] = [];
  for (const path of labels) {
    if (missing(path, "--labels")) continue;
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      problems.push(`--labels ${path}: not JSON: ${(error as Error).message}`);
      continue;
    }
    const parsed = blindLabelsSchema.safeParse(data);
    if (parsed.success) blindLabels.push(parsed.data);
    else problems.push(`--labels ${path}: not a label file: ${parsed.error.message}`);
  }

  if (problems.length > 0) throw new CommandFailure(problems);
  return {
    ...(lookup === undefined ? {} : { answers: lookup }),
    ...(blindLabels.length === 0 ? {} : { blindLabels }),
  };
}
