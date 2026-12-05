import { execFileSync } from "node:child_process";

/** A file as a git revision holds it. */
export type AtRevision =
  | { readonly kind: "found"; readonly text: string }
  /** The revision exists but has no such file, as before the lockfile's first write. */
  | { readonly kind: "absent" }
  /** No such revision, as before a repository's first commit. */
  | { readonly kind: "no-revision" };

export type ReadAtRevision = (revision: string, path: string) => AtRevision;

/** Reads `path`, relative to the working directory, at `revision` with git. */
export const readWithGit: ReadAtRevision = (revision, path) => gitIn(undefined)(revision, path);

/** The same, in the repository at `cwd`, with `path` relative to it. */
export function gitIn(cwd: string | undefined): ReadAtRevision {
  return (revision, path) => readAt(cwd, revision, path);
}

function readAt(cwd: string | undefined, revision: string, path: string): AtRevision {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd === undefined ? {} : { cwd }),
    });
  try {
    git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  } catch {
    return { kind: "no-revision" };
  }
  try {
    git(["cat-file", "-e", `${revision}:./${path}`]);
  } catch {
    return { kind: "absent" };
  }
  return { kind: "found", text: git(["show", `${revision}:./${path}`]) };
}
