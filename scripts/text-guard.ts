// Refuses text that must never be committed: any of a private list of terms, and any absolute
// home-directory path. It reports where a match is and which term matched by number, never
// the term itself, because CI logs can be read by anyone who can read the repository.
//
// Terms come from the TEXT_GUARD_TERMS environment variable (CI) or, locally, from the file
// named by `git config textguard.termsFile`, relative to the main checkout, so every worktree
// shares one untracked copy. One term per line; blank lines are ignored.
//
//   text-guard --files --commits    every tracked file, path and commit message (CI)
//   text-guard --staged             the files staged for the next commit (pre-commit)
//   text-guard --message-file <f>   one commit message (commit-msg)

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type Hit = { line: number; match: number | "home-path" };

// Built from parts so this file's own source never matches it.
const HOME_PATH = new RegExp(["/(?:Us", "ers|ho", "me)/[\\w.-]+"].join(""));

export function parseTerms(text: string): string[] {
  return text.split(/\r?\n/).map((term) => term.trim().toLowerCase());
}

export function scanText(text: string, terms: readonly string[]): Hit[] {
  const hits: Hit[] = [];
  text.split(/\r?\n/).forEach((content, index) => {
    const lower = content.toLowerCase();
    terms.forEach((term, termIndex) => {
      if (term !== "" && lower.includes(term)) hits.push({ line: index + 1, match: termIndex + 1 });
    });
    if (HOME_PATH.test(content)) hits.push({ line: index + 1, match: "home-path" });
  });
  return hits;
}

export function describe(where: string, hit: Hit): string {
  const what = hit.match === "home-path" ? "home-directory path" : `term ${hit.match}`;
  return `${where}:${hit.line}: ${what}`;
}

function git(args: readonly string[]): Buffer {
  return execFileSync("git", args, { maxBuffer: 256 * 1024 * 1024 });
}

function loadTerms(): string[] {
  const fromEnv = process.env.TEXT_GUARD_TERMS;
  if (fromEnv !== undefined && fromEnv.trim() !== "") return parseTerms(fromEnv);

  let configured: string;
  try {
    configured = git(["config", "--get", "textguard.termsFile"]).toString().trim();
  } catch {
    throw new Error("No terms: set TEXT_GUARD_TERMS, or git config textguard.termsFile <path>.");
  }
  const commonDir = git(["rev-parse", "--path-format=absolute", "--git-common-dir"])
    .toString()
    .trim();
  const mainCheckout = dirname(commonDir);
  const path = isAbsolute(configured) ? configured : resolve(mainCheckout, configured);
  const terms = parseTerms(readFileSync(path, "utf8"));
  if (!terms.some((term) => term !== "")) throw new Error("The terms file has no terms.");
  return terms;
}

function isBinary(content: Buffer): boolean {
  return content.subarray(0, 8000).includes(0);
}

function splitNul(output: Buffer): string[] {
  return output
    .toString()
    .split("\0")
    .filter((part) => part !== "");
}

function* trackedFiles(): Generator<[string, Buffer]> {
  for (const path of splitNul(git(["ls-files", "-z"]))) {
    yield [path, readFileSync(path)];
  }
}

function* stagedFiles(): Generator<[string, Buffer]> {
  const paths = splitNul(git(["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]));
  for (const path of paths) yield [path, git(["show", `:${path}`])];
}

function* commitMessages(): Generator<[string, string]> {
  let log: Buffer;
  try {
    log = git(["log", "--format=%H%x00%B%x00"]);
  } catch {
    return; // no commits yet
  }
  const parts = splitNul(log);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    yield [`commit ${(parts[i] ?? "").trim().slice(0, 12)}`, parts[i + 1] ?? ""];
  }
}

function main(argv: readonly string[]): number {
  const terms = loadTerms();
  const problems: string[] = [];
  const check = (where: string, text: string) => {
    for (const hit of scanText(text, terms)) problems.push(describe(where, hit));
  };
  const checkFiles = (files: Iterable<[string, Buffer]>) => {
    for (const [path, content] of files) {
      for (const hit of scanText(path, terms)) problems.push(describe(`path of ${path}`, hit));
      if (!isBinary(content)) check(path, content.toString("utf8"));
    }
  };

  if (argv.includes("--files")) checkFiles(trackedFiles());
  if (argv.includes("--staged")) checkFiles(stagedFiles());
  if (argv.includes("--commits")) {
    for (const [where, message] of commitMessages()) check(where, message);
  }
  const messageFlag = argv.indexOf("--message-file");
  if (messageFlag !== -1) {
    const file = argv[messageFlag + 1];
    if (file === undefined) throw new Error("--message-file needs a path.");
    // Lines git strips from the message (comments) are not part of what gets committed.
    const message = readFileSync(file, "utf8")
      .split(/\r?\n/)
      .map((line) => (line.startsWith("#") ? "" : line))
      .join("\n");
    check("commit message", message);
  }

  for (const problem of problems) console.error(problem);
  if (problems.length > 0) {
    console.error(`text guard: ${problems.length} problem(s); the terms are in the guard's list.`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`text guard: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
