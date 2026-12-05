import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { CommandFailure } from "./handlers.ts";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex");

export const lockEntrySchema = z.strictObject({
  version: z.number().int().positive(),
  fingerprint: sha256,
  sourceHash: sha256,
});
export type LockEntry = z.output<typeof lockEntrySchema>;

/**
 * What `stillpoint check` holds each contract and fulfiller to: its declared version with the
 * fingerprint of its code at that version, and the parser and scheme the fingerprints were
 * taken with.
 */
export const lockfileSchema = z.strictObject({
  parser: z.strictObject({
    name: z.string().min(1),
    version: z.string().min(1),
    scheme: z.number().int().positive(),
  }),
  contracts: z.record(z.string().min(1), lockEntrySchema),
  fulfillers: z.record(z.string().min(1), lockEntrySchema),
});
export type Lockfile = z.output<typeof lockfileSchema>;

export const DEFAULT_LOCKFILE = "stillpoint.lock.json";

/** The lockfile at `path`, or undefined when there's none yet. */
export function readLockfile(path: string): Lockfile | undefined {
  if (!existsSync(path)) return undefined;
  return parseLockfile(readFileSync(path, "utf8"), path);
}

/** A lockfile's text, parsed; `where` names it in a problem. */
export function parseLockfile(text: string, where: string): Lockfile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new CommandFailure([`${where} isn't JSON: ${(error as Error).message}`]);
  }
  const parsed = lockfileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CommandFailure([
      `${where} isn't a stillpoint lockfile:`,
      z.prettifyError(parsed.error),
    ]);
  }
  return parsed.data;
}

/** Keys sorted, two-space indent and a trailing newline, so a change is a small, stable diff. */
export function formatLockfile(lock: Lockfile): string {
  return `${JSON.stringify(sortKeys(lockfileSchema.parse(lock)), null, 2)}\n`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, child]) => [key, sortKeys(child)]),
  );
}
