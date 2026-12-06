#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { AnyContract } from "../contract/index.ts";
import type { SqliteLedger } from "../ledger/sqlite/index.ts";
import { createLoop } from "../loop/index.ts";
import { serveStdio } from "../server/index.ts";
import { createHandlers } from "./create.ts";
import { CommandFailure } from "./handlers.ts";
import { buildProgram } from "./program.ts";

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

function loopOver(ledger: SqliteLedger, contracts: readonly AnyContract[]) {
  return createLoop({
    ledger,
    contracts,
    now: () => new Date().toISOString(),
    newRunId: () => randomUUID(),
  });
}

const handlers = createHandlers({
  openReview: async (db, contracts) => {
    // A review reads runs that were served into a ledger; a missing file is a mistyped path,
    // and opening it would leave an empty ledger behind.
    if (!existsSync(db)) throw new CommandFailure([`There's no ledger at ${db}`]);
    return loopOver(await open(db), contracts);
  },
  serve: async ({ db, contracts, label }) => {
    const ledger = await open(db);
    // stdout carries the protocol, so nothing else may write to it from here on.
    await serveStdio(loopOver(ledger, contracts), contracts, label === undefined ? {} : { label });
    serving = true;
  },
  openLedger: async (db) => {
    if (!existsSync(db)) throw new CommandFailure([`There's no ledger at ${db}`]);
    return open(db);
  },
  now: () => new Date().toISOString(),
  output: {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
});

try {
  await buildProgram(handlers).parseAsync(process.argv);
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
