import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Which of our own modules each place may import. A new layer adds its row in its milestone's
// main step; the order is the dependency order, lowest first.
const SRC_LAYERS: Record<string, readonly string[]> = {
  contract: [],
  validate: ["contract"],
  schema: ["contract"],
  ledger: ["contract"],
  loop: ["contract", "validate", "schema", "ledger"],
  server: ["contract", "validate", "schema", "ledger", "loop"],
  run: ["contract", "validate", "ledger", "loop"],
  fingerprint: ["contract"],
  judgment: ["contract"],
  cases: ["contract", "validate", "ledger"],
  stats: ["contract", "validate", "ledger"],
  promotion: ["contract", "validate", "schema", "ledger", "cases", "stats"],
  acts: ["contract", "ledger"],
  cli: [
    "contract",
    "ledger",
    "loop",
    "server",
    "run",
    "fingerprint",
    "judgment",
    "cases",
    "stats",
    "promotion",
    "acts",
  ],
};

// Packages any module may import, and the places each other package is confined to, so a
// driver or framework stays behind the layer that wraps it.
const ANYWHERE = new Set(["zod", "fast-check", "vitest"]);
const CONFINED: Record<string, readonly string[]> = {
  "better-sqlite3": ["src/ledger"],
  "@modelcontextprotocol/sdk": ["src/server", "test"],
  commander: ["src/cli"],
  // Parsing source is the check command's job alone; nothing that fills or serves runs loads it.
  "@babel/parser": ["src/fingerprint"],
};

/** The package a bare specifier names: `@scope/name` or `name`, without a subpath. */
function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return (specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1)).join("/");
}

type Place =
  | { kind: "src"; layer: string }
  | { kind: "example"; name: string }
  | { kind: "other"; top: string };

function placeOf(file: string): Place {
  const [top, second] = relative(root, file).split("/");
  if (top === "src") {
    return { kind: "src", layer: second === undefined || second.endsWith(".ts") ? "" : second };
  }
  if (top === "examples" && second !== undefined) return { kind: "example", name: second };
  return { kind: "other", top: top ?? "" };
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

const IMPORT =
  /(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3] ?? "");
}

const TYPE_ONLY = /^\s*(?:import|export)\s+type\b/;

/**
 * The imports that load when the module does: no dynamic import, which loads only when its
 * line runs, and no type-only import, which the build erases.
 */
function loadedOnImport(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(IMPORT)].flatMap((m) =>
    m[2] !== undefined || TYPE_ONLY.test(m[0]) ? [] : [m[1] ?? m[3] ?? ""],
  );
}

/** Every module that loads when the entry does, through relative imports, the entry included. */
function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of loadedOnImport(file)) {
      if (specifier.startsWith(".")) queue.push(resolve(dirname(file), specifier));
    }
  }
  return seen;
}

/** Why an import breaks the layering rule, or undefined if it's allowed. */
function violation(file: string, specifier: string): string | undefined {
  const from = placeOf(file);
  if (specifier.startsWith("node:")) return undefined;

  if (specifier === "stillpoint" || specifier.startsWith("stillpoint/")) {
    return from.kind === "src"
      ? "src imports itself by relative path, not by package name"
      : undefined;
  }
  if (!specifier.startsWith(".")) {
    const name = packageOf(specifier);
    if (ANYWHERE.has(name)) return undefined;
    const places = CONFINED[name];
    if (places === undefined) return `imports an unlisted package "${name}"`;
    const at = relative(root, file);
    return places.some((place) => at.startsWith(`${place}/`))
      ? undefined
      : `imports "${name}", which only ${places.join(", ")} may import`;
  }

  const to = placeOf(resolve(dirname(file), specifier));
  if (from.kind === "src") {
    if (to.kind !== "src") return "src imports from outside src";
    if (from.layer === "" || to.layer === from.layer) return undefined;
    const allowed = SRC_LAYERS[from.layer];
    if (allowed === undefined) return `src/${from.layer} has no row in SRC_LAYERS`;
    return allowed.includes(to.layer)
      ? undefined
      : `src/${from.layer} imports src/${to.layer || "index"}`;
  }
  if (to.kind === "src") return 'imports src by relative path; import "stillpoint" instead';
  if (from.kind === "example" && to.kind === "example" && to.name !== from.name) {
    return `example ${from.name} imports example ${to.name}`;
  }
  if (from.kind === "example" && to.kind === "other") return `example imports ${to.top}/`;
  return undefined;
}

describe("the layering rule", () => {
  it("holds for every module", () => {
    const problems = ["src", "examples", "evals", "scripts", "test"]
      .flatMap((dir) => {
        try {
          return sourceFiles(join(root, dir));
        } catch {
          return []; // a folder a later milestone adds
        }
      })
      .flatMap((file) =>
        importsOf(file).flatMap((specifier) => {
          const why = violation(file, specifier);
          return why === undefined ? [] : [`${relative(root, file)}: "${specifier}": ${why}`];
        }),
      );
    expect(problems).toEqual([]);
  });

  it("catches the imports it forbids", () => {
    const at = (path: string) => join(root, path);
    expect(violation(at("src/contract/a.ts"), "../validate/index.ts")).toMatch(
      /imports src\/validate/,
    );
    expect(violation(at("src/validate/a.ts"), "../schema/index.ts")).toMatch(/imports src\/schema/);
    expect(violation(at("src/validate/a.ts"), "../../evals/x.ts")).toMatch(/outside src/);
    expect(violation(at("src/validate/a.ts"), "stillpoint")).toMatch(/by package name/);
    expect(violation(at("examples/a/contract.ts"), "../../src/index.ts")).toMatch(/"stillpoint"/);
    expect(violation(at("examples/a/contract.ts"), "../b/data.ts")).toMatch(/imports example b/);
    expect(violation(at("evals/x.ts"), "lodash")).toMatch(/unlisted package/);
    expect(violation(at("src/ledger/a.ts"), "../server/index.ts")).toMatch(/imports src\/server/);
    expect(violation(at("src/loop/a.ts"), "better-sqlite3")).toMatch(/only src\/ledger/);
    expect(violation(at("src/server/a.ts"), "@babel/parser")).toMatch(/only src\/fingerprint/);
    expect(violation(at("src/loop/a.ts"), "../fingerprint/index.ts")).toMatch(
      /imports src\/fingerprint/,
    );
    expect(violation(at("src/loop/a.ts"), "@modelcontextprotocol/sdk/server/mcp.js")).toMatch(
      /only src\/server, test/,
    );
  });

  it("allows the imports the rule permits", () => {
    const at = (path: string) => join(root, path);
    expect(violation(at("src/validate/a.ts"), "../contract/index.ts")).toBeUndefined();
    expect(violation(at("src/index.ts"), "./validate/index.ts")).toBeUndefined();
    expect(violation(at("examples/a/contract.ts"), "stillpoint")).toBeUndefined();
    expect(violation(at("examples/a/contract.ts"), "./data.ts")).toBeUndefined();
    expect(violation(at("evals/golden.ts"), "../examples/a/contract.ts")).toBeUndefined();
    expect(violation(at("src/server/a.ts"), "../loop/index.ts")).toBeUndefined();
    expect(violation(at("src/ledger/sqlite/a.ts"), "better-sqlite3")).toBeUndefined();
    expect(violation(at("src/server/a.ts"), "@modelcontextprotocol/sdk/server/mcp.js")).toBe(
      undefined,
    );
    expect(violation(at("vitest.config.ts"), "vitest/config")).toBeUndefined();
  });

  it("keeps the native SQLite driver out of the main entry", () => {
    // Defining or checking a contract mustn't need a native build; the ledger has its own entry.
    const loadsDriver = (entry: string) =>
      [...reachable(join(root, entry))]
        .filter((file) => importsOf(file).some((s) => packageOf(s) === "better-sqlite3"))
        .map((file) => relative(root, file));
    expect(loadsDriver("src/index.ts")).toEqual([]);
    expect(loadsDriver("src/ledger/sqlite/index.ts")).toEqual([
      "src/ledger/sqlite/better-sqlite3.ts",
    ]);
  });

  it("follows only the imports that load with the module", () => {
    const dir = mkdtempSync(join(tmpdir(), "layering-"));
    try {
      writeFileSync(
        join(dir, "entry.ts"),
        'import type { T } from "./typed.ts";\nexport type { U } from "./typed2.ts";\nimport { a } from "./a.ts";\nexport async function load() {\n  return import("./lazy.ts");\n}\n',
      );
      for (const name of ["typed", "typed2", "a", "lazy"]) {
        writeFileSync(join(dir, `${name}.ts`), "export {};\n");
      }
      const names = [...reachable(join(dir, "entry.ts"))].map((file) => relative(dir, file));
      expect(names.sort()).toEqual(["a.ts", "entry.ts"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads every form of import", () => {
    const forms =
      'import { a } from "./a.ts";\nexport * from "./b.ts";\nimport "./c.ts";\nawait import("./d.ts");';
    const text = [...forms.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? m[3]);
    expect(text).toEqual(["./a.ts", "./b.ts", "./c.ts", "./d.ts"]);
  });
});
