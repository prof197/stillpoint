import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  FINGERPRINT_SCHEME,
  FingerprintError,
  fingerprintModule,
  installedParser,
  strip,
} from "./fingerprint.ts";

// Each test writes a small synthetic module graph to its own temporary folder.
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function graph(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "stillpoint-fingerprint-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function fingerprintOf(files: Record<string, string>, entry = "contract.ts") {
  return fingerprintModule(pathToFileURL(join(graph(files), entry)).href);
}

const HELPER = `export const limit = 100;\nexport function label(n: number) { return \`n=\${n}\`; }\n`;
const CONTRACT =
  'import { label, limit } from "./helper.ts";\nexport const contract = { version: 1, check: (n: number) => n < limit && label(n) };\n';

describe("the fingerprint", () => {
  it("doesn't move when only formatting or comments change, while the source hash does", () => {
    const base = fingerprintOf({ "contract.ts": CONTRACT, "helper.ts": HELPER });
    const reformatted = fingerprintOf({
      "contract.ts": `// The rules.\nimport {label,limit} from './helper.ts'\n\nexport const contract = {\n  version: 1,\n  /** inner */ check: (n: number) => (n < limit) && label(n),\n};\n`,
      "helper.ts": `/* block */\nexport const limit = 1_0_0\nexport function label(n: number) {\n  return \`n=\${n}\` // trailing\n}\n`,
    });
    expect(reformatted.fingerprint).toBe(base.fingerprint);
    expect(reformatted.sourceHash).not.toBe(base.sourceHash);
  });

  it("moves when code changes anywhere in the graph: a helper, a string, a number", () => {
    const base = fingerprintOf({ "contract.ts": CONTRACT, "helper.ts": HELPER });
    for (const helper of [
      HELPER.replace("100", "101"),
      HELPER.replace("n=", "count="),
      `${HELPER}export const unused = true;\n`,
    ]) {
      expect(fingerprintOf({ "contract.ts": CONTRACT, "helper.ts": helper }).fingerprint).not.toBe(
        base.fingerprint,
      );
    }
    const operator = CONTRACT.replace("n < limit", "n <= limit");
    expect(operator).not.toBe(CONTRACT);
    expect(fingerprintOf({ "contract.ts": operator, "helper.ts": HELPER }).fingerprint).not.toBe(
      base.fingerprint,
    );
    const renamed = fingerprintOf({
      "contract.ts": CONTRACT.replace("./helper.ts", "./limits.ts"),
      "limits.ts": HELPER,
    });
    expect(renamed.fingerprint).not.toBe(base.fingerprint);
  });

  it("is the same for the same source in any folder, from a file URL or a path", () => {
    const files = { "contract.ts": CONTRACT, "helper.ts": HELPER };
    const root = graph(files);
    const byPath = fingerprintModule(join(root, "contract.ts"));
    expect(fingerprintOf(files)).toEqual(byPath);
    expect(byPath.parser).toEqual(installedParser());
  });

  it("follows every form of relative import, and names each module from the entry's folder", () => {
    const result = fingerprintOf(
      {
        "rules/contract.ts": [
          'import type { Shape } from "./types.ts";',
          'import "./side-effect.ts";',
          'export * from "./reexported.ts";',
          'export { named } from "../shared/named.ts";',
          'type Lazy = typeof import("./typed.ts");',
          'const lazy = await import("./lazy.js");',
          'import data from "./data.json" with { type: "json" };',
          'import { readFileSync } from "node:fs";',
          'import path from "path";',
          'const runtime = readFileSync(new URL("./runtime.json", import.meta.url));',
        ].join("\n"),
        "rules/types.ts": "export type Shape = { a: number };",
        "rules/side-effect.ts": "globalThis.x = 1;",
        "rules/reexported.ts": "export const r = 1;",
        "rules/typed.ts": "export const t = 1;",
        "rules/lazy.js": 'import "./deep.mjs";',
        "rules/deep.mjs": "export default 1;",
        "rules/data.json": '{ "b": 1, "a": 2 }',
        "rules/runtime.json": "{}",
        "shared/named.ts": 'import "../rules/contract.ts";\nexport const named = 1;',
      },
      "rules/contract.ts",
    );
    expect(result.modules).toEqual([
      "../shared/named.ts",
      "contract.ts",
      "data.json",
      "deep.mjs",
      "lazy.js",
      "reexported.ts",
      "side-effect.ts",
      "typed.ts",
      "types.ts",
    ]);
  });

  it("hashes JSON as canonical JSON", () => {
    const entry = 'import data from "./data.json" with { type: "json" };\nexport default data;';
    const base = fingerprintOf({ "contract.ts": entry, "data.json": '{"a":1,"b":[1,2]}' });
    const reordered = fingerprintOf({
      "contract.ts": entry,
      "data.json": '{\n  "b": [1, 2],\n  "a": 1\n}\n',
    });
    const changed = fingerprintOf({ "contract.ts": entry, "data.json": '{"a":1,"b":[2,1]}' });
    expect(reordered.fingerprint).toBe(base.fingerprint);
    expect(changed.fingerprint).not.toBe(base.fingerprint);
  });

  it("stops a package import at its specifier, never reading the package", () => {
    const pkg = (version: string) => ({
      "node_modules/left-shim/package.json": `{"name":"left-shim","version":"${version}"}`,
      "node_modules/left-shim/index.js": `export default "${version}";`,
      "node_modules/@scope/kit/package.json": '{"name":"@scope/kit","version":"1.0.0"}',
    });
    const entry =
      'import shim from "left-shim";\nimport { a } from "@scope/kit/sub";\nexport default shim;';
    const base = fingerprintOf({ "contract.ts": entry, ...pkg("1.0.0") });
    expect(base.modules).toEqual(["contract.ts"]);
    expect(fingerprintOf({ "contract.ts": entry, ...pkg("2.0.0") }).fingerprint).toBe(
      base.fingerprint,
    );
    const otherSubpath = entry.replace("@scope/kit/sub", "@scope/kit/other");
    expect(fingerprintOf({ "contract.ts": otherSubpath, ...pkg("1.0.0") }).fingerprint).not.toBe(
      base.fingerprint,
    );
  });

  it("finds packages in a node_modules above the module, and the enclosing package by name", () => {
    const result = fingerprintOf(
      {
        "package.json": '{"name":"own-lib","exports":{".":"./src/index.ts"}}',
        "node_modules/workspace-kit/package.json": '{"name":"workspace-kit"}',
        "examples/a/contract.ts": 'import "own-lib";\nimport "workspace-kit";',
      },
      "examples/a/contract.ts",
    );
    expect(result.modules).toEqual(["contract.ts"]);
  });

  it("fails on what it can't follow: a computed import, an alias, an unwritten extension", () => {
    const fails = (files: Record<string, string>, message: RegExp) => {
      expect(() => fingerprintOf(files)).toThrow(FingerprintError);
      expect(() => fingerprintOf(files)).toThrow(message);
    };
    fails({ "contract.ts": "const m = await import(name);" }, /isn't a string literal/);
    fails({ "contract.ts": "const m = await import(`./a.ts`);" }, /isn't a string literal/);
    fails({ "contract.ts": 'import { a } from "@/helpers/a.ts";' }, /installed package/);
    fails({ "contract.ts": 'import { a } from "helpers";' }, /installed package/);
    fails(
      {
        "package.json": '{"name":"own-lib"}',
        "contract.ts": 'import "own-lib";',
      },
      /installed package/,
    );
    fails({ "contract.ts": 'import { a } from "#helpers";' }, /subpath import/);
    fails({ "contract.ts": 'import { a } from "https://example.test/a.js";' }, /URL/);
    fails(
      { "contract.ts": 'import "./helper";', helper: "", "helper.ts": "" },
      /no file|extensionless/,
    );
    fails(
      { "contract.ts": 'import "./helper.js";', "helper.ts": "" },
      /doesn't resolve as written/,
    );
    fails({ "contract.ts": 'import "./styles.css";', "styles.css": "" }, /\.css module/);
    fails({ "contract.ts": "export const = ;" }, /contract\.ts: /);
    expect(() => fingerprintModule("https://example.test/contract.ts")).toThrow(/isn't a file URL/);
  });

  it("names the module and the import that failed", () => {
    expect(() =>
      fingerprintOf({ "contract.ts": 'import "./a.ts";', "a.ts": 'import "./missing.ts";' }),
    ).toThrow(/^a\.ts: "\.\/missing\.ts" doesn't resolve as written/);
  });

  it("reads the parser's version from its installed package.json", () => {
    const manifest = JSON.parse(
      readFileSync(join(process.cwd(), "node_modules/@babel/parser/package.json"), "utf8"),
    );
    expect(installedParser()).toEqual({
      name: "@babel/parser",
      version: manifest.version,
      scheme: FINGERPRINT_SCHEME,
    });
  });
});

describe("strip", () => {
  it("drops positions, raw text, comments and tokens, and keeps everything else", () => {
    expect(
      strip({
        type: "File",
        start: 0,
        end: 9,
        loc: {},
        range: [0, 9],
        comments: [],
        tokens: [],
        program: {
          type: "NumericLiteral",
          value: 1000,
          extra: { raw: "1_000", parenthesized: true },
          leadingComments: [{ type: "CommentLine", value: "x" }],
          trailingComments: [],
          innerComments: [],
          body: [{ type: "Identifier", name: "a", start: 3 }],
        },
      }),
    ).toEqual({
      type: "File",
      program: { type: "NumericLiteral", value: 1000, body: [{ type: "Identifier", name: "a" }] },
    });
  });
});

describe("a fulfiller's fingerprint", () => {
  const FULFILLER =
    'import { contract } from "./contract.ts";\nimport type { Shape } from "./types.ts";\nimport { round } from "./math.ts";\nexport const bot = { contract, fill: (s: Shape) => round(s.n) };\n';
  const files = {
    "bot.ts": FULFILLER,
    "contract.ts": 'import { limit } from "./rules.ts";\nexport const contract = { limit };\n',
    "rules.ts": "export const limit = 100;\n",
    "types.ts": "export interface Shape { n: number }\n",
    "math.ts": "export const round = Math.round;\n",
  };
  const of = (changed: Record<string, string>) => {
    const root = graph({ ...files, ...changed });
    const contracts = new Map([[realpathSync(join(root, "contract.ts")), "toy_contract"]]);
    return fingerprintModule(join(root, "bot.ts"), { contracts, skipTypeOnly: true });
  };

  it("stops at a contract's module, keeping only its name, and skips type-only imports", () => {
    expect(of({}).modules).toEqual(["bot.ts", "contract.ts", "math.ts"]);
    const base = of({});
    expect(of({ "contract.ts": "export const contract = { limit: 5 };\n" }).fingerprint).toBe(
      base.fingerprint,
    );
    expect(of({ "rules.ts": "export const limit = 7;\n" }).fingerprint).toBe(base.fingerprint);
    expect(of({ "types.ts": "export interface Shape { n: string }\n" }).fingerprint).toBe(
      base.fingerprint,
    );
    expect(of({ "math.ts": "export const round = Math.floor;\n" }).fingerprint).not.toBe(
      base.fingerprint,
    );
  });

  it("still follows an import whose specifiers are all inline types, since it loads the module", () => {
    const inline = FULFILLER.replace(
      'import type { Shape } from "./types.ts";',
      'import { type Shape } from "./types.ts";',
    );
    expect(of({ "bot.ts": inline }).modules).toContain("types.ts");
  });

  it("follows type-only imports for a contract, as before", () => {
    const root = graph(files);
    expect(fingerprintModule(join(root, "bot.ts")).modules).toEqual([
      "bot.ts",
      "contract.ts",
      "math.ts",
      "rules.ts",
      "types.ts",
    ]);
  });
});
