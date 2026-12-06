import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson } from "../contract/index.ts";
import { type StoredEvent, storedEventSchema } from "./events.ts";
import type { Ledger } from "./ledger.ts";

/**
 * The committed-ledger format: one file per run, `<run id>.jsonl`, holding the run's events in
 * seq order, one per line, each as canonical JSON. A ledger committed to the repo this way shows
 * a changed run as a readable diff of the lines that changed, and any ledger can be rebuilt from
 * the files by appending their events again, so cases come from `cases()` as they would live.
 */

const RUN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** One run's events as the lines of its file. */
export function formatRun(events: readonly StoredEvent[]): string {
  checkRun(events, "the run");
  return events.map((event) => `${canonicalJson(event)}\n`).join("");
}

/** One run's file read back, each line parsed as a stored event and the whole held to one run. */
export function parseRun(text: string, where: string): StoredEvent[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const events = lines.map((line, index) => {
    const parsed = (() => {
      try {
        return storedEventSchema.safeParse(JSON.parse(line));
      } catch {
        return undefined;
      }
    })();
    if (parsed === undefined) throw new Error(`${where}:${index + 1}: not JSON`);
    if (!parsed.success) {
      throw new Error(`${where}:${index + 1}: not a stored event: ${parsed.error.message}`);
    }
    return parsed.data as StoredEvent;
  });
  checkRun(events, where);
  return events;
}

/**
 * Writes every run the ledger holds, or one population's, as `<dir>/<run id>.jsonl`, and returns
 * the run ids written in the order the runs started. Files for other runs are left alone.
 */
export async function writeRunFiles(
  ledger: Ledger,
  dir: string,
  filter?: { readonly population?: string },
): Promise<string[]> {
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const start of await ledger.runs(filter)) {
    writeFileSync(join(dir, fileOf(start.runId)), formatRun(await ledger.events(start.runId)));
    written.push(start.runId);
  }
  return written;
}

/** Every run file in `dir`, each run's events in seq order, runs in the order they started. */
export function readRunFiles(dir: string): StoredEvent[][] {
  const runs = readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => {
      const events = parseRun(readFileSync(join(dir, name), "utf8"), join(dir, name));
      if (fileOf(events[0]?.runId ?? "") !== name) {
        throw new Error(`${join(dir, name)}: holds run "${events[0]?.runId}", not its name's`);
      }
      return events;
    });
  // Runs started in the same instant keep a fixed order, so a rebuilt ledger lists them the
  // same way on every machine.
  return runs.sort((a, b) => {
    const [x, y] = [a[0], b[0]];
    if (x === undefined || y === undefined) return 0;
    return Date.parse(x.at) - Date.parse(y.at) || (x.runId < y.runId ? -1 : 1);
  });
}

/** Appends every run in `dir` to the ledger, which numbers each event as the file did. */
export async function loadRunFiles(dir: string, into: Ledger): Promise<number> {
  const runs = readRunFiles(dir);
  for (const events of runs) {
    for (const { seq, ...event } of events) {
      const stored = await into.append(event as Parameters<Ledger["append"]>[0]);
      if (stored.seq !== seq) {
        throw new Error(`Run "${event.runId}": event ${seq} was stored as ${stored.seq}`);
      }
    }
  }
  return runs.length;
}

function fileOf(runId: string): string {
  if (!RUN_FILE.test(runId)) throw new Error(`Run id "${runId}" can't name a file`);
  return `${runId}.jsonl`;
}

/** A run's events: one run, starting with its start, numbered 1, 2, 3 with no gap. */
function checkRun(events: readonly StoredEvent[], where: string): void {
  const [first] = events;
  if (first?.type !== "run_started") throw new Error(`${where}: doesn't start with run_started`);
  events.forEach((event, index) => {
    if (event.runId !== first.runId) {
      throw new Error(`${where}: event ${event.seq} belongs to run "${event.runId}"`);
    }
    if (event.seq !== index + 1)
      throw new Error(`${where}: event ${index + 1} is numbered ${event.seq}`);
  });
}
