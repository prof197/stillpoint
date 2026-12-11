#!/usr/bin/env node
import { existsSync } from "node:fs";
import type { AnyContract, JudgmentSource } from "../contract/index.ts";
import { cachedSource, fileCache, liveJudgment, liveJudgmentProblems } from "../judgment/index.ts";
import type { SqliteLedger } from "../ledger/sqlite/index.ts";
import { createLoop } from "../loop/index.ts";
import { serveStdio } from "../server/index.ts";
import { createHandlers } from "./create.ts";
import { CommandFailure } from "./handlers.ts";
import { buildProgram } from "./program.ts";
import { replayHandlers } from "./replay.ts";

// The command's entry point. It isn't exported from the library, so using stillpoint as a
// library never loads the CLI's parser. Here, and only here, the real clock, run ids and the
// SQLite ledger are chosen; everything below takes them as arguments.

const opened: SqliteLedger[] = [];
let serving = false;

// better-sqlite3 is an optional peer dependency, loaded only by the commands that open a ledger,
// so `stillpoint check` runs without it.
async function open(db: string): Promise<SqliteLedger> {
  let sqlite: typeof import("../ledger/sqlite/index.ts");
  try {
    sqlite = await import("../ledger/sqlite/index.ts");
  } catch (error) {
    if ((error as { code?: unknown }).code !== "ERR_MODULE_NOT_FOUND") throw error;
    throw new CommandFailure([
      "This command records runs with better-sqlite3, which isn't installed: npm install better-sqlite3",
    ]);
  }
  const ledger = sqlite.SqliteLedger.open(db);
  opened.push(ledger);
  return ledger;
}

function loopOver(
  ledger: SqliteLedger,
  contracts: readonly AnyContract[],
  judgment: JudgmentSource,
) {
  return createLoop({
    ledger,
    contracts,
    judgment,
  });
}

// Reviews and corrections never reach a judgment: a person's decision is the label, and the
// loop asks a source only at an agent's submit. The loop still refuses a judged contract with
// no source at all, so a correction of a judged contract's run gets one that would say why,
// should it ever be asked.
const reviewsNeverJudge: JudgmentSource = async () => ({
  ok: false,
  error: "Reviews never judge",
  costUsd: 0,
});

const openLedger = async (db: string) => {
  if (!existsSync(db)) throw new CommandFailure([`There's no ledger at ${db}`]);
  return open(db);
};
const now = () => new Date().toISOString();
const output = {
  out: (line: string) => process.stdout.write(`${line}\n`),
  err: (line: string) => process.stderr.write(`${line}\n`),
};

const handlers = createHandlers({
  openReview: async (db, contracts) => {
    // A review reads runs that were served into a ledger; a missing file is a mistyped path,
    // and opening it would leave an empty ledger behind.
    if (!existsSync(db)) throw new CommandFailure([`There's no ledger at ${db}`]);
    return loopOver(await open(db), contracts, reviewsNeverJudge);
  },
  serve: async ({ db, contracts, label, answers, liveJudgment: live }) => {
    // A missing key is found before serving, not by the first submit that needs it.
    if (live === true) {
      const models = contracts.flatMap((contract) =>
        contract.judgment === undefined ? [] : [contract.judgment.model],
      );
      const problems = liveJudgmentProblems(models);
      if (problems.length > 0) throw new CommandFailure(problems);
    }
    const judgment = cachedSource(
      fileCache(answers ?? "stillpoint-answers.jsonl"),
      live === true ? liveJudgment() : undefined,
    );
    const ledger = await open(db);
    // stdout carries the protocol, so nothing else may write to it from here on.
    await serveStdio(
      loopOver(ledger, contracts, judgment),
      contracts,
      label === undefined ? {} : { label },
    );
    serving = true;
  },
  openLedger,
  now,
  output,
});

const replay = replayHandlers({ openLedger, now, output });

try {
  await buildProgram({ ...handlers, ...replay }).parseAsync(process.argv);
} catch (error) {
  // A CommandFailure is the person's to act on, one line each; anything else is a fault.
  const lines =
    error instanceof CommandFailure
      ? error.problems
      : [error instanceof Error ? error.message : String(error)];
  for (const line of lines) process.stderr.write(`${line}\n`);
  process.exitCode = 1;
} finally {
  // A server keeps its ledger until stdin closes and the process exits.
  if (!serving) for (const ledger of opened) ledger.close();
}
