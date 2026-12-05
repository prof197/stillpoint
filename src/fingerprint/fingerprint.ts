import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type ParserOptions, parse } from "@babel/parser";
import { z } from "zod";
import { hashJson } from "../contract/index.ts";

/**
 * How a fingerprint was taken: the parser, and the scheme that turns its tree into a hash. A new
 * parser can shape the same code differently, and so can a change to the parse options or to
 * what is stripped, so fingerprints compare only when all three match.
 */
export interface ParserIdentity {
  readonly name: string;
  readonly version: string;
  readonly scheme: number;
}

/**
 * Raise this with any change to the parse options, to STRIPPED, or to how the trees are
 * combined: each moves every fingerprint while the parser stays the same, and a lockfile
 * written under the old scheme then asks for a rehash rather than for version bumps.
 */
export const FINGERPRINT_SCHEME = 2;

export interface Fingerprint {
  /** SHA-256 over the parser and every module's syntax tree, without positions or comments. */
  readonly fingerprint: string;
  /**
   * SHA-256 over the raw bytes of every file reached by relative import, past the fingerprint's
   * boundaries, so a parser or scheme upgrade can prove no source moved.
   */
  readonly sourceHash: string;
  readonly parser: ParserIdentity;
  /** Every module hashed, relative to the entry's directory with POSIX separators, sorted. */
  readonly modules: readonly string[];
}

export interface FingerprintOptions {
  /**
   * Modules that define a contract the check holds to its own version, by real path, with the
   * contract's name. The fingerprint stops at them, keeping only the name, so a fulfiller that
   * imports a contract needs no bump when only the contract's rules change.
   */
  readonly contracts?: ReadonlyMap<string, string>;
  /**
   * Leave out `import type`, `export type ... from` and `typeof import()`, which load nothing at
   * run time. An import with inline `type` specifiers still loads its module, so it's followed.
   */
  readonly skipTypeOnly?: boolean;
}

/** Why a module graph can't be fingerprinted; the fingerprint would miss code it runs. */
export class FingerprintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FingerprintError";
  }
}

const packageJsonSchema = z.object({ name: z.string().min(1), version: z.string().min(1) });

let installed: ParserIdentity | undefined;

/** The installed @babel/parser, read from its package.json. */
export function installedParser(): ParserIdentity {
  if (installed === undefined) {
    const { name, version } = packageJsonSchema.parse(
      createRequire(import.meta.url)("@babel/parser/package.json"),
    );
    installed = { name, version, scheme: FINGERPRINT_SCHEME };
  }
  return installed;
}

/**
 * Hashes the module at `entry` (a file URL, as a contract's `source` is, or a path) and every
 * module it reaches by relative import. Each module's syntax tree is hashed with positions, raw
 * text and comments stripped, so reformatting or recommenting moves nothing while any change to
 * code does. A package import stops at its specifier: the package's code and version are its
 * own release's business, and a lockfile pins them.
 */
export function fingerprintModule(
  entry: string | URL,
  options: FingerprintOptions = {},
): Fingerprint {
  const { contracts, skipTypeOnly = false } = options;
  const entryPath = realpathOf(toPath(entry), `the entry ${String(entry)}`);
  const root = dirname(entryPath);

  // Every module reached by any relative import, boundaries ignored.
  const files = new Map<string, Parsed>();
  for (let pending = [entryPath], file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) continue;
    const path = relative(root, file).split(sep).join("/");
    const bytes = readFileSync(file);
    const text = bytes.toString("utf8");
    if (extname(file) === ".json") {
      files.set(file, { path, bytes, tree: { json: parseJson(text, path) }, imports: [] });
      continue;
    }
    const ast = parseModule(text, file, path);
    const imports: Import[] = [];
    for (const { specifier, typeOnly } of importsOf(ast, path)) {
      const target = resolveImport(specifier, file, path);
      if (target === undefined) continue;
      imports.push({ target, typeOnly });
      pending.push(target);
    }
    files.set(file, { path, bytes, tree: { ast: strip(ast) }, imports });
  }

  // The modules the fingerprint covers: it stops at a contract's module, keeping only the
  // contract's name, since the contract's own version covers that module and its imports.
  const covered = new Map<string, unknown>();
  for (let pending = [entryPath], file = pending.pop(); file !== undefined; file = pending.pop()) {
    const parsed = files.get(file) as Parsed;
    if (covered.has(parsed.path)) continue;
    const contract = file === entryPath ? undefined : contracts?.get(file);
    if (contract !== undefined) {
      covered.set(parsed.path, { contract });
      continue;
    }
    covered.set(parsed.path, parsed.tree);
    for (const { target, typeOnly } of parsed.imports) {
      if (!(skipTypeOnly && typeOnly)) pending.push(target);
    }
  }

  // The source hash covers every file reached, boundaries ignored, so it means the same thing
  // under every scheme: a rehash after a boundary changes can still prove no byte moved.
  const sources = createHash("sha256");
  for (const { path, bytes } of [...files.values()].sort((a, b) => compare(a.path, b.path))) {
    // The path and length frame each file, so moving bytes between files changes the hash.
    sources.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  const paths = [...covered.keys()].sort(compare);
  const parser = installedParser();
  return {
    fingerprint: hashJson({
      parser: { name: parser.name, version: parser.version, scheme: parser.scheme },
      modules: paths.map((path) => ({ path, ...(covered.get(path) as object) })),
    }),
    sourceHash: sources.digest("hex"),
    parser,
    modules: paths,
  };
}

interface Import {
  readonly target: string;
  /** `import type` and the like, which load nothing at run time. */
  readonly typeOnly: boolean;
}

interface Parsed {
  readonly path: string;
  readonly bytes: Buffer;
  readonly tree: unknown;
  readonly imports: readonly Import[];
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Positions, raw text (`extra` also holds parenthesization and trailing commas), comments and
// tokens: everything formatting or a comment can change without changing what the code does.
const STRIPPED = new Set([
  "start",
  "end",
  "loc",
  "range",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "comments",
  "tokens",
]);

/** The syntax tree without what formatting and comments can move, and with everything else. */
export function strip(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(strip);
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (!STRIPPED.has(key)) out[key] = strip(value);
  }
  return out;
}

const TYPESCRIPT = new Set([".ts", ".mts", ".cts"]);
const JAVASCRIPT = new Set([".js", ".mjs", ".cjs"]);

function parseModule(text: string, file: string, path: string): unknown {
  const ext = extname(file);
  const plugins: ParserOptions["plugins"] = TYPESCRIPT.has(ext)
    ? ["typescript"]
    : ext === ".tsx"
      ? ["typescript", "jsx"]
      : ext === ".jsx"
        ? ["jsx"]
        : JAVASCRIPT.has(ext)
          ? []
          : undefined;
  if (plugins === undefined) {
    throw new FingerprintError(`${path}: can't fingerprint a ${ext || "extensionless"} module`);
  }
  try {
    return parse(text, {
      sourceType: ext === ".cjs" || ext === ".cts" ? "commonjs" : "module",
      plugins,
      // Spelled out, though they're Babel 8's defaults, because they set the tree's shape.
      createImportExpressions: true,
      createParenthesizedExpressions: false,
    });
  } catch (error) {
    throw new FingerprintError(`${path}: ${error instanceof Error ? error.message : error}`);
  }
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new FingerprintError(`${path}: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Every module specifier the tree names: static imports and re-exports, side-effect and type
 * imports, `import()` and `typeof import()` types, and `import x = require()`. A dynamic import
 * of anything but a string literal fails, because the module it loads can't be known.
 */
function importsOf(ast: unknown, path: string): { specifier: string; typeOnly: boolean }[] {
  const found: { specifier: string; typeOnly: boolean }[] = [];
  const visit = (node: unknown, inType: boolean): void => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child, inType);
      return;
    }
    if (node === null || typeof node !== "object") return;
    const n = node as Record<string, unknown> & { type?: unknown };
    // An inline `type` specifier doesn't count: the declaration still loads its module.
    const typeOnly = inType || n.importKind === "type" || n.exportKind === "type";
    switch (n.type) {
      case "ImportDeclaration":
      case "ExportAllDeclaration":
      case "ExportNamedDeclaration":
        if (n.source != null) {
          found.push({ specifier: stringOf(n.source, path, "an import"), typeOnly });
        }
        break;
      case "ImportExpression":
        found.push({ specifier: stringOf(n.source, path, "a dynamic import"), typeOnly });
        break;
      case "TSImportType":
        // Babel 8 names it `source`; Babel 7 named it `argument`, which a rehash may meet.
        found.push({
          specifier: stringOf(n.source ?? n.argument, path, "an import type"),
          typeOnly: true,
        });
        break;
      case "TSExternalModuleReference":
        found.push({ specifier: stringOf(n.expression, path, "an import require"), typeOnly });
        break;
    }
    // Only `import type x = require()` passes its kind down, to the reference inside it.
    const passDown = typeOnly && n.type === "TSImportEqualsDeclaration";
    for (const [key, value] of Object.entries(n)) {
      if (!STRIPPED.has(key)) visit(value, inType || passDown);
    }
  };
  visit(ast, false);
  return found;
}

function stringOf(node: unknown, path: string, what: string): string {
  const n = node as { type?: unknown; value?: unknown } | null | undefined;
  if (n?.type === "StringLiteral" && typeof n.value === "string") return n.value;
  throw new FingerprintError(
    `${path}: ${what} whose specifier isn't a string literal can load any module, so it can't be fingerprinted`,
  );
}

/**
 * The file a relative import loads, resolved exactly as written; undefined for a package or a
 * builtin, which stop at their name. Anything that resolves some other way (a path alias, a
 * subpath import, a URL) would hide code from the hash, so it fails.
 */
function resolveImport(specifier: string, from: string, path: string): string | undefined {
  const where = `${path}: "${specifier}"`;
  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/")) {
    const target = resolve(dirname(from), specifier);
    if (!existsSync(target) || !statSync(target).isFile()) {
      throw new FingerprintError(
        `${where} doesn't resolve as written: there's no file ${target}. Write the import with its extension.`,
      );
    }
    return realpathOf(target, where);
  }
  if (specifier.startsWith("file:")) return realpathOf(fileURLToPath(specifier), where);
  if (isBuiltin(specifier)) return undefined;
  if (specifier.startsWith("#")) {
    throw new FingerprintError(
      `${where} is a subpath import, which maps to files the fingerprint wouldn't follow; import the file by its relative path`,
    );
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) {
    throw new FingerprintError(`${where} is a URL, which can't be fingerprinted`);
  }
  if (!isInstalled(packageOf(specifier), dirname(from))) {
    throw new FingerprintError(
      `${where} doesn't resolve to an installed package. If it's a path alias, import the file by its relative path, so the fingerprint follows it.`,
    );
  }
  return undefined;
}

/** `@scope/name` or `name`, without a subpath. */
function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return (specifier.startsWith("@") ? parts.slice(0, 2) : parts.slice(0, 1)).join("/");
}

/**
 * Whether Node would find the package from `dir`: in a node_modules above it (workspace packages
 * are linked there too), or as the enclosing package naming itself, which Node allows when its
 * package.json has exports.
 */
function isInstalled(name: string, dir: string): boolean {
  let enclosing: string | undefined;
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, "node_modules", name, "package.json"))) return true;
    const manifest = join(at, "package.json");
    if (enclosing === undefined && existsSync(manifest)) enclosing = manifest;
    if (dirname(at) === at) break;
  }
  if (enclosing === undefined) return false;
  try {
    const own = JSON.parse(readFileSync(enclosing, "utf8")) as {
      name?: unknown;
      exports?: unknown;
    };
    return own.name === name && own.exports !== undefined;
  } catch {
    return false;
  }
}

function toPath(entry: string | URL): string {
  if (entry instanceof URL || entry.startsWith("file:")) return fileURLToPath(entry);
  if (URL.canParse(entry) && !/^[a-z]:[\\/]/i.test(entry)) {
    throw new FingerprintError(`${entry} isn't a file URL, so there's no source to fingerprint`);
  }
  return resolve(entry);
}

function realpathOf(file: string, what: string): string {
  try {
    return realpathSync(file);
  } catch {
    throw new FingerprintError(`${what}: there's no file ${file}`);
  }
}
