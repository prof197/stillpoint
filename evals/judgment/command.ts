import { existsSync } from "node:fs";
import {
  type AnyContract,
  fileCache,
  liveJudgmentProblems,
  readCacheFile,
  readRunFiles,
} from "stillpoint";
import { Budget, SPEND_CAP_USD } from "../agent/budget.ts";
import type { PriceTable } from "../agent/prices.ts";
import {
  answerMissing,
  budgetedJudgment,
  formatAnswerTally,
  formatPlan,
  planBackfill,
} from "./backfill.ts";

/** What the backfill reads and writes. */
export interface JudgmentFiles {
  readonly contract: AnyContract;
  /**
   * The contract's frozen earlier versions, whose answers are tallied beside the current one's
   * but never asked for: only the current version takes new answers.
   */
  readonly earlier?: readonly AnyContract[];
  /** The contract's committed run ledgers, one JSONL file per run. */
  readonly ledgersDir: string;
  /** The committed answer cache, appended to with `--live`. */
  readonly answersFile: string;
  /** The agent evals' spend log, which every live call is held to and recorded in. */
  readonly spendLog: string | URL;
  /** The agent evals' price table, which the spend cap prices calls at. */
  readonly prices: () => PriceTable;
}

export interface CommandDeps {
  readonly now: () => string;
  readonly fetch?: typeof fetch;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface CommandResult {
  readonly output: string;
  readonly exitCode: number;
}

/**
 * Finds the judgment requests the committed runs need and the cache doesn't hold. By default a
 * dry run: it reports how many there are and what answering them could cost, and calls
 * nothing. `--live` asks the pinned model for each missing one, each call allowed by the spend
 * cap first and logged after, and keeps the answers in the cache.
 */
export async function judgmentsCommand(
  files: JudgmentFiles,
  args: readonly string[],
  deps: CommandDeps,
): Promise<CommandResult> {
  const unknown = args.filter((arg) => arg !== "--live");
  if (unknown.length > 0) {
    return {
      output: `Unknown argument ${unknown.join(" ")}; judgments takes only --live.`,
      exitCode: 2,
    };
  }
  const { contract } = files;
  const judgment = contract.judgment;
  if (judgment === undefined) {
    return {
      output: `${contract.name}@${contract.version} has no judgment; there is nothing to answer.`,
      exitCode: 0,
    };
  }
  if (!existsSync(files.ledgersDir)) {
    return { output: `No recorded runs at ${files.ledgersDir}.`, exitCode: 1 };
  }
  const runs = readRunFiles(files.ledgersDir);
  const plan = planBackfill(contract, runs, new Set(readCacheFile(files.answersFile).keys()));
  const lines = formatPlan(plan);
  const tally = () => {
    const cache = readCacheFile(files.answersFile);
    return [...(files.earlier ?? []), contract]
      .filter((version) => version.judgment !== undefined)
      .flatMap((version) => formatAnswerTally(version, runs, cache));
  };
  if (!args.includes("--live")) {
    lines.push(...tally());
    lines.push(
      "Dry run: nothing was called. With --live, the missing ones are answered within the spend cap.",
    );
    return { output: lines.join("\n"), exitCode: 0 };
  }
  if (plan.missing.length === 0) {
    lines.push("Every request is cached; nothing was called.");
    return { output: lines.join("\n"), exitCode: 0 };
  }
  const problems = liveJudgmentProblems([judgment.model], deps.env ?? process.env);
  if (problems.length > 0) {
    return { output: [...lines, ...problems].join("\n"), exitCode: 1 };
  }

  const budget = new Budget({ log: files.spendLog, prices: files.prices, now: deps.now });
  lines.push(`$${budget.spent().toFixed(4)} of the $${SPEND_CAP_USD.toFixed(2)} cap spent before.`);
  const result = await answerMissing(
    plan.missing,
    fileCache(files.answersFile),
    budgetedJudgment(budget, {
      ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
      ...(deps.env === undefined ? {} : { env: deps.env }),
    }),
    deps.now,
  );
  lines.push(
    `Answered ${result.answered} of ${plan.missing.length} for $${result.costUsd.toFixed(4)}; the answers are in ${files.answersFile}.`,
  );
  for (const { runId, error } of result.failed) lines.push(`  ${runId}: ${error}`);
  if (result.stopped !== undefined) lines.push(`Stopped: ${result.stopped}`);
  lines.push(...tally());
  const failed = result.stopped !== undefined || result.failed.length > 0;
  return { output: lines.join("\n"), exitCode: failed ? 1 : 0 };
}
