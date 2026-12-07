// Tags a release, and only one that can be trusted: a clean HEAD on main whose versions all say
// the release's number, that has just passed the full check, and that nothing changed while the
// check ran. A tag made by hand after a commit that failed its hook lands on the commit before
// it; this script refuses instead.
//
//   release <version> [--title <words>] [--push]
//
// --title adds a few words to the tag's message ("stillpoint 0.5.0: chains"). --push sends main
// and the tag to origin in one atomic push, so neither arrives without the other.

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ReleaseOptions {
  readonly version: string;
  readonly title?: string | undefined;
  readonly push: boolean;
}

/** What the release does to the world, passed in so a test can stand in for git and npm. */
export interface ReleaseTools {
  /** Runs git and resolves to its trimmed output; throws when git fails. */
  readonly git: (args: readonly string[]) => string;
  /** Runs the full check with its output shown; true when it passed. */
  readonly check: () => boolean;
  /** Reads a tracked file at the working tree's root. */
  readonly read: (path: string) => string;
  readonly log: (line: string) => void;
}

export class ReleaseRefusal extends Error {
  constructor(message: string) {
    super(`${message} Nothing was tagged.`);
    this.name = "ReleaseRefusal";
  }
}

const VERSION = /^\d+\.\d+\.\d+$/;

/** The versions a release must agree on, each read from the file that declares it. */
function declaredVersions(read: ReleaseTools["read"]): Record<string, string | undefined> {
  const pkg = JSON.parse(read("package.json")) as { version?: string };
  const lock = JSON.parse(read("package-lock.json")) as {
    version?: string;
    packages?: Record<string, { version?: string }>;
  };
  const constant = /STILLPOINT_VERSION = "([^"]+)"/.exec(read("src/contract/version.ts"))?.[1];
  return {
    "package.json": pkg.version,
    "package-lock.json": lock.version,
    'package-lock.json packages[""]': lock.packages?.[""]?.version,
    STILLPOINT_VERSION: constant,
  };
}

function cleanTree(git: ReleaseTools["git"]): boolean {
  return git(["status", "--porcelain", "--untracked-files=all"]) === "";
}

/** Tags HEAD as the release and resolves to the commit tagged; throws ReleaseRefusal if not. */
export function release(options: ReleaseOptions, tools: ReleaseTools): string {
  const { git, log } = tools;
  const { version } = options;
  if (!VERSION.test(version)) {
    throw new ReleaseRefusal(`"${version}" isn't a version: give one like 0.5.0.`);
  }
  const tag = `v${version}`;

  let branch: string;
  try {
    branch = git(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    throw new ReleaseRefusal("HEAD is detached, not on main.");
  }
  if (branch !== "main") throw new ReleaseRefusal(`HEAD is on "${branch}", not main.`);
  if (!cleanTree(git)) {
    throw new ReleaseRefusal(
      "The working tree has changes or untracked files; commit or remove them.",
    );
  }
  const wrong = Object.entries(declaredVersions(tools.read)).filter(([, v]) => v !== version);
  if (wrong.length > 0) {
    const list = wrong.map(([where, v]) => `${where} is ${v ?? "missing"}`).join(", ");
    throw new ReleaseRefusal(`The release is ${version}, but ${list}.`);
  }
  if (git(["tag", "--list", tag]) !== "") throw new ReleaseRefusal(`Tag ${tag} already exists.`);

  const head = git(["rev-parse", "HEAD"]);
  log(`Checking ${head.slice(0, 7)} before tagging it ${tag}.`);
  if (!tools.check()) throw new ReleaseRefusal("The check failed.");
  // The check builds and rewrites reports; a release must be the commit that was checked, as
  // committed, so anything the check changed means HEAD didn't pass as it stands.
  if (git(["rev-parse", "HEAD"]) !== head) {
    throw new ReleaseRefusal("HEAD moved while the check ran.");
  }
  if (!cleanTree(git)) {
    throw new ReleaseRefusal("The check changed tracked files, so HEAD isn't what passed.");
  }

  const message = `stillpoint ${version}${options.title === undefined ? "" : `: ${options.title}`}`;
  git(["tag", "--annotate", tag, "--message", message, head]);
  log(`Tagged ${head.slice(0, 7)} as ${tag} ("${message}").`);
  if (options.push) {
    git(["push", "--atomic", "origin", `${head}:refs/heads/main`, `refs/tags/${tag}`]);
    log(`Pushed main and ${tag} to origin.`);
  } else {
    log(`Push them together with: git push --atomic origin main refs/tags/${tag}`);
  }
  return head;
}

export function parseArgs(args: readonly string[]): ReleaseOptions {
  let version: string | undefined;
  let title: string | undefined;
  let push = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--push") push = true;
    else if (arg === "--title") {
      title = args[i + 1];
      if (title === undefined || title.startsWith("--")) {
        throw new ReleaseRefusal("--title needs its words.");
      }
      i += 1;
    } else if (arg?.startsWith("--")) throw new ReleaseRefusal(`Unknown option ${arg}.`);
    else if (version === undefined) version = arg;
    else throw new ReleaseRefusal(`One version only; "${arg}" is extra.`);
  }
  if (version === undefined) throw new ReleaseRefusal("Give the version to release.");
  return { version, title, push };
}

function main(args: readonly string[]): number {
  const tools: ReleaseTools = {
    git: (gitArgs) => execFileSync("git", gitArgs, { encoding: "utf8" }).trim(),
    check: () => spawnSync("npm", ["run", "check"], { stdio: "inherit" }).status === 0,
    read: (path) => readFileSync(path, "utf8"),
    log: (line) => console.log(line),
  };
  try {
    release(parseArgs(args), tools);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
