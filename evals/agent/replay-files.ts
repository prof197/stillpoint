import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Ledger,
  loadRunFiles,
  type ReplayRecord,
  replayRecordSchema,
  writeRunFiles,
} from "stillpoint";
import { z } from "zod";
import { providerSchema } from "./results.ts";

/**
 * The committed agent-eval replays: each replay run in the eval ledgers' format, under
 * `ledgers/<contract>/`, and each pass's record as a line of `passes.jsonl`. Apart from the
 * harness that makes them, so what reads them loads no live fulfiller.
 */

export const REPLAYS_DIR = new URL("./replays/", import.meta.url);

const PASSES_FILE = "passes.jsonl";
const AGENTS_FILE = "agents.json";

/**
 * Who each pass's fulfiller is, by its config hash: a pass records only the hash, and a case
 * for a population with no live runs names its provider and model from here.
 */
const agentsSchema = z.record(
  z.string().min(1),
  z.strictObject({ provider: providerSchema, model: z.string().min(1) }),
);
export type ReplayAgents = z.output<typeof agentsSchema>;

/**
 * Writes each replay run as `<dir>/ledgers/<contract>/<run id>.jsonl`, the eval ledgers' format,
 * and each pass's record as a line of `<dir>/passes.jsonl`. Only the passes' populations are
 * written, so the eval runs the ledger also holds stay in their own files.
 */
export async function writeReplays(
  ledger: Ledger,
  dir: string,
  agents: ReplayAgents,
): Promise<void> {
  const records = await ledger.replayRecords();
  for (const record of records) {
    await writeRunFiles(ledger, join(dir, "ledgers", record.contract.name), {
      population: record.population,
    });
  }
  const lines = records.map(({ seq: _, ...record }) => JSON.stringify(record));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, PASSES_FILE), lines.length === 0 ? "" : `${lines.join("\n")}\n`);
  // Kept across passes, so an agent whose config has since changed still names its passes.
  const all = { ...readReplayAgents(dir), ...agents };
  const sorted = Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1)));
  writeFileSync(join(dir, AGENTS_FILE), `${JSON.stringify(sorted, null, 2)}\n`);
}

/** The committed passes' agents by config hash; none when nothing has been written. */
export function readReplayAgents(dir: string): ReplayAgents {
  let text: string;
  try {
    text = readFileSync(join(dir, AGENTS_FILE), "utf8");
  } catch {
    return {};
  }
  const parsed = agentsSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`${join(dir, AGENTS_FILE)}: not a map of agents`);
  return parsed.data;
}

/** Loads committed replays into a ledger that already holds the cases they replay. */
export async function loadReplays(dir: string, into: Ledger): Promise<number> {
  let passes: string;
  try {
    passes = readFileSync(join(dir, PASSES_FILE), "utf8");
  } catch {
    return 0;
  }
  const ledgers = join(dir, "ledgers");
  for (const contract of readdirSync(ledgers, { withFileTypes: true })) {
    if (contract.isDirectory()) await loadRunFiles(join(ledgers, contract.name), into);
  }
  const records = passes
    .split("\n")
    .filter((line) => line !== "")
    .map((line, i): ReplayRecord => {
      const parsed = replayRecordSchema.safeParse(JSON.parse(line));
      if (!parsed.success) throw new Error(`${join(dir, PASSES_FILE)}:${i + 1}: not a pass record`);
      return parsed.data;
    });
  for (const record of records) await into.recordReplay(record);
  return records.length;
}
