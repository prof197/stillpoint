import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const BIOME = fileURLToPath(new URL("../node_modules/.bin/biome", import.meta.url));

/** One attempt at formatting: the text in, the formatted text out, within `timeout` ms. */
export type FormatAttempt = (text: string, path: string, timeout: number) => string;

const runBiome: FormatAttempt = (text, path, timeout) =>
  execFileSync(BIOME, ["format", `--stdin-file-path=${path}`], {
    input: text,
    encoding: "utf8",
    cwd: ROOT,
    timeout,
  });

/** Every call measured takes well under a second; a call past this is stuck, not slow. */
export const FORMAT_TIMEOUT_MS = 20_000;

/**
 * Laid out by the repo's own formatter, as the committed file would be, so a rewritten report
 * passes the lint step. `path` is the file's path from the repo root, which picks the language
 * and the settings that apply to it; the text comes in on stdin.
 *
 * The formatter has been seen to hang on stdin, rarely and only under a full check's load, and
 * the cause hasn't been found. A hang is retried once, and said so on stderr so a pattern shows;
 * a second fails the step with a message that names it, rather than the commit hanging.
 */
export function biomeFormat(
  text: string,
  path: string,
  attempt: FormatAttempt = runBiome,
  warn: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): string {
  try {
    return attempt(text, path, FORMAT_TIMEOUT_MS);
  } catch (error) {
    if (!timedOut(error)) throw error;
    warn(`biome format ${path} hung past ${FORMAT_TIMEOUT_MS / 1000}s; trying once more`);
  }
  try {
    return attempt(text, path, FORMAT_TIMEOUT_MS);
  } catch (error) {
    if (!timedOut(error)) throw error;
    throw new Error(
      `biome format ${path} hung past ${FORMAT_TIMEOUT_MS / 1000}s twice; nothing was written`,
    );
  }
}

function timedOut(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ETIMEDOUT";
}
