import { describe, expect, it } from "vitest";
import { parseArgs, type ReleaseTools, release } from "./release.ts";

const HEAD = "a".repeat(40);

/** A repository as the release sees it, with every git call it makes written down. */
function repo(
  overrides: {
    branch?: string | Error;
    status?: string[];
    versions?: Partial<Record<"pkg" | "lock" | "lockRoot" | "constant", string>>;
    tags?: string;
    check?: () => boolean;
    headAfterCheck?: string;
  } = {},
) {
  const versions = { pkg: "0.5.0", lock: "0.5.0", lockRoot: "0.5.0", constant: "0.5.0" };
  Object.assign(versions, overrides.versions);
  const statuses = [...(overrides.status ?? ["", ""])];
  const calls: string[][] = [];
  let checked = false;
  const tools: ReleaseTools = {
    git(args) {
      calls.push([...args]);
      switch (args[0]) {
        case "symbolic-ref":
          if (overrides.branch instanceof Error) throw overrides.branch;
          return overrides.branch ?? "main";
        case "status":
          return statuses.shift() ?? "";
        case "tag":
          return args[1] === "--list" ? (overrides.tags ?? "") : "";
        case "rev-parse":
          return checked ? (overrides.headAfterCheck ?? HEAD) : HEAD;
        default:
          return "";
      }
    },
    check() {
      checked = true;
      return overrides.check?.() ?? true;
    },
    read(path) {
      if (path === "package.json") return JSON.stringify({ version: versions.pkg });
      if (path === "package-lock.json") {
        return JSON.stringify({
          version: versions.lock,
          packages: { "": { version: versions.lockRoot } },
        });
      }
      return `export const STILLPOINT_VERSION = "${versions.constant}";`;
    },
    log() {},
  };
  const tagged = () => calls.filter((call) => call[0] === "tag" && call[1] === "--annotate");
  const pushed = () => calls.filter((call) => call[0] === "push");
  return { tools, calls, tagged, pushed, wasChecked: () => checked };
}

describe("release", () => {
  it("tags the checked HEAD with the release's message", () => {
    const r = repo();
    expect(release({ version: "0.5.0", title: "chains", push: false }, r.tools)).toBe(HEAD);
    expect(r.wasChecked()).toBe(true);
    expect(r.tagged()).toEqual([
      ["tag", "--annotate", "v0.5.0", "--message", "stillpoint 0.5.0: chains", HEAD],
    ]);
    expect(r.pushed()).toEqual([]);
  });

  it("pushes main and the tag in one atomic push when asked", () => {
    const r = repo();
    release({ version: "0.5.0", push: true }, r.tools);
    expect(r.pushed()).toEqual([
      ["push", "--atomic", "origin", `${HEAD}:refs/heads/main`, "refs/tags/v0.5.0"],
    ]);
  });

  it("refuses a HEAD off main or detached, before checking anything", () => {
    for (const branch of ["m6/loop", new Error("detached")]) {
      const r = repo({ branch });
      expect(() => release({ version: "0.5.0", push: false }, r.tools)).toThrow(
        /not (on )?main\. Nothing was tagged\./,
      );
      expect(r.wasChecked()).toBe(false);
    }
  });

  it("refuses a working tree with changes or untracked files", () => {
    const r = repo({ status: ["?? notes.txt"] });
    expect(() => release({ version: "0.5.0", push: false }, r.tools)).toThrow(/untracked files/);
    expect(r.wasChecked()).toBe(false);
  });

  it("refuses when any declared version isn't the release's, naming each", () => {
    const r = repo({ versions: { lockRoot: "0.4.0", constant: "0.4.0" } });
    expect(() => release({ version: "0.5.0", push: false }, r.tools)).toThrow(
      'The release is 0.5.0, but package-lock.json packages[""] is 0.4.0, STILLPOINT_VERSION is 0.4.0.',
    );
  });

  it("refuses a version that's already tagged, or isn't a version", () => {
    expect(() =>
      release({ version: "0.5.0", push: false }, repo({ tags: "v0.5.0" }).tools),
    ).toThrow(/already exists/);
    expect(() => release({ version: "v0.5", push: false }, repo().tools)).toThrow(
      /isn't a version/,
    );
  });

  it("tags nothing when the check fails", () => {
    const r = repo({ check: () => false });
    expect(() => release({ version: "0.5.0", push: true }, r.tools)).toThrow(/The check failed/);
    expect(r.tagged()).toEqual([]);
    expect(r.pushed()).toEqual([]);
  });

  it("tags nothing when HEAD moved or tracked files changed while the check ran", () => {
    const moved = repo({ headAfterCheck: "b".repeat(40) });
    expect(() => release({ version: "0.5.0", push: false }, moved.tools)).toThrow(/HEAD moved/);
    expect(moved.tagged()).toEqual([]);

    const changed = repo({ status: ["", " M evals/coverage/expense_split.md"] });
    expect(() => release({ version: "0.5.0", push: false }, changed.tools)).toThrow(
      /changed tracked files/,
    );
    expect(changed.tagged()).toEqual([]);
  });
});

describe("parseArgs", () => {
  it("reads a version, a title and --push", () => {
    expect(parseArgs(["0.5.0", "--title", "chains", "--push"])).toEqual({
      version: "0.5.0",
      title: "chains",
      push: true,
    });
    expect(parseArgs(["0.5.0"])).toEqual({ version: "0.5.0", title: undefined, push: false });
  });

  it("refuses a missing or extra version, an unknown option, and a bare --title", () => {
    expect(() => parseArgs([])).toThrow(/Give the version/);
    expect(() => parseArgs(["0.5.0", "0.6.0"])).toThrow(/One version only/);
    expect(() => parseArgs(["0.5.0", "--force"])).toThrow(/Unknown option --force/);
    expect(() => parseArgs(["0.5.0", "--title"])).toThrow(/needs its words/);
  });
});
