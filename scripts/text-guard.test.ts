import { expect, describe as group, it } from "vitest";
import { describe, parseTerms, scanText } from "./text-guard.ts";

// Synthetic terms; the real list never appears in the repository.
const terms = parseTerms("zebracorn\n\nQuillfeather\n");
const home = (root: string) => `/${root}/someone/project`;

group("scanText", () => {
  it("matches a term case-insensitively, anywhere in a word", () => {
    expect(scanText("ok\nthe ZEBRACORNS ran\nmegaquillfeathered", terms)).toEqual([
      { line: 2, match: 1 },
      { line: 3, match: 3 },
    ]);
  });

  it("numbers terms by their line in the list, skipping nothing", () => {
    expect(scanText("quillfeather", terms)).toEqual([{ line: 1, match: 3 }]);
  });

  it("refuses absolute home-directory paths", () => {
    expect(scanText(`cd ${home("Users")}`, terms)).toEqual([{ line: 1, match: "home-path" }]);
    expect(scanText(`x ${home("home")}`, terms)).toEqual([{ line: 1, match: "home-path" }]);
    expect(scanText("/usr/local/bin and ~/project", terms)).toEqual([]);
  });

  it("passes clean text", () => {
    expect(scanText("const zebra = corn;", terms)).toEqual([]);
  });
});

group("describe", () => {
  it("names the place and the term number, never the term", () => {
    const line = describe("README.md", { line: 4, match: 1 });
    expect(line).toBe("README.md:4: term 1");
    expect(line).not.toContain("zebracorn");
    expect(describe("commit abc", { line: 2, match: "home-path" })).toBe(
      "commit abc:2: home-directory path",
    );
  });
});
