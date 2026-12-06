import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnyContract } from "../contract/index.ts";
import { type CaseFile, caseFileSchema } from "./format.ts";

/**
 * A contract's cases folder: `cases/` beside the module that defines it, so its cases are
 * committed with its code. The contract's `source` is that module's URL.
 */
export function casesDirOf(contract: AnyContract): string {
  if (!contract.source.startsWith("file:")) {
    throw new Error(
      `Contract "${contract.name}": its source ${contract.source} isn't a file URL, so it has no folder for cases`,
    );
  }
  return join(dirname(fileURLToPath(contract.source)), "cases");
}

/**
 * A case file's text: two-space JSON with every object's keys sorted, ending in a newline. A
 * value's keys arrive in whatever order its producer wrote them; sorting them means exporting
 * the same case again writes the same bytes, and a changed case diffs only where it changed.
 */
export function formatCaseFile(file: CaseFile): string {
  return `${JSON.stringify(sortKeys(caseFileSchema.parse(file)), null, 2)}\n`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** One case file read on its own, or undefined when there is none at `path`. */
export function readCaseFile(path: string): CaseFile | undefined {
  if (!existsSync(path)) return undefined;
  let parsed: ReturnType<typeof caseFileSchema.safeParse>;
  try {
    parsed = caseFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error(`${path}: not JSON`);
  }
  if (!parsed.success) throw new Error(`${path}: not a case file: ${parsed.error.message}`);
  return parsed.data;
}

/** Writes a case file's text at `path`, making its folder; false when it already held it. */
export function writeCaseFile(path: string, file: CaseFile): boolean {
  const text = formatCaseFile(file);
  if (existsSync(path) && readFileSync(path, "utf8") === text) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return true;
}
