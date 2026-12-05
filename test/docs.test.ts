import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Built from parts so this file doesn't contain the token it looks for.
const PLACEHOLDER = ["{{", "measured", "}}"].join("");

// Docs that report numbers; CLAUDE.md names the token to explain it, so it's left out.
const REPORTED = /^(README\.md|DESIGN\.md|CHANGELOG\.md|docs\/.*\.md|examples\/[^/]+\/README\.md)$/;

describe("docs", () => {
  it(`hold no number still marked ${PLACEHOLDER}`, () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" })
      .split("\0")
      .filter((path) => REPORTED.test(path));
    const drafts = tracked.filter((path) => readFileSync(path, "utf8").includes(PLACEHOLDER));
    expect(drafts).toEqual([]);
  });
});
