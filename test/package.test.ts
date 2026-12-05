import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

// Node won't strip types under node_modules, so an installed stillpoint must be built
// JavaScript. Packing runs `prepare`, which builds dist/, as a git install does.
const packed = JSON.parse(
  execFileSync("npm", ["pack", "--dry-run", "--json", "--silent"], { encoding: "utf8" }),
)[0] as { files: { path: string }[] };
const files = packed.files.map((file) => file.path).sort();

// Unpacked inside the repo's node_modules, so the installed copy resolves its dependencies
// from there, as it would in a project that installed it.
const scratch = mkdtempSync(join("node_modules", ".stillpoint-pack-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function install(): string {
  const tarball = JSON.parse(
    execFileSync("npm", ["pack", "--json", "--silent", "--pack-destination", scratch], {
      encoding: "utf8",
    }),
  )[0].filename as string;
  const target = join(scratch, "node_modules", "stillpoint");
  mkdirSync(target, { recursive: true });
  execFileSync("tar", ["-xzf", join(scratch, tarball), "-C", target, "--strip-components=1"]);
  return target;
}

describe("the package", () => {
  it("ships the built library, its types and the CLI, and no source, tests or examples", () => {
    for (const path of [
      "dist/index.js",
      "dist/index.d.ts",
      "dist/ledger/sqlite/index.js",
      "dist/ledger/sqlite/index.d.ts",
      "dist/cli/main.js",
      "package.json",
      "README.md",
      "LICENSE",
    ]) {
      expect(files).toContain(path);
    }
    const stray = files.filter((path) =>
      /(^(src|test|examples|evals|scripts|docs)\/)|\.test\.|conformance|fake-review/.test(path),
    );
    expect(stray).toEqual([]);
  });

  it("loads from node_modules, both entry points and the CLI", () => {
    const target = install();
    const probe = join(scratch, "probe.mjs");
    writeFileSync(
      probe,
      [
        'import { defineContract, createLoop } from "stillpoint";',
        'import { SqliteLedger } from "stillpoint/sqlite";',
        "const ledger = SqliteLedger.open(':memory:');",
        "console.log(typeof defineContract, typeof createLoop, (await ledger.runs()).length);",
      ].join("\n"),
    );
    expect(execFileSync("node", [probe], { encoding: "utf8" }).trim()).toBe("function function 0");
    const help = execFileSync("node", [join(target, "dist/cli/main.js"), "--help"], {
      encoding: "utf8",
    });
    expect(help).toMatch(/^Usage: stillpoint/);
  });
});
