import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { type AnyContract, isContract, questionGaps } from "../contract/index.ts";
import {
  type Fingerprint,
  FingerprintError,
  type FingerprintOptions,
  fingerprintModule,
  installedParser,
  type ParserIdentity,
} from "../fingerprint/index.ts";
import {
  formatLockfile,
  type LockEntry,
  type LockedVersion,
  type Lockfile,
  lockedVersion,
  parseLockfile,
  readLockfile,
} from "./lockfile.ts";
import { type ReadAtRevision, readWithGit } from "./revision.ts";

/**
 * The brand the run wrapper puts on a fulfiller. It's a registered symbol, so the check command
 * recognizes fulfillers from any copy of stillpoint without importing the wrapper's code.
 */
export const FULFILLER_BRAND = Symbol.for("stillpoint.fulfiller");

export type Kind = "contract" | "fulfiller";

/** A contract or fulfiller a module exports, as it declares itself. */
export interface Declared {
  readonly kind: Kind;
  readonly name: string;
  readonly version: number;
  readonly source: string;
  /** `module#export`, for messages. */
  readonly where: string;
  /**
   * For a contract, what its judgment's questions lack that a current version must give them,
   * one line each. Held against the current version only: a frozen one keeps its questions as
   * recorded.
   */
  readonly gaps?: readonly string[];
}

/** A declared entry with its fingerprint, or why it couldn't be taken. */
export type Measured = Declared &
  ({ readonly measured: LockedVersion; readonly error?: never } | { readonly error: string });

export type ImportModule = (path: string) => Promise<Record<string, unknown>>;

export const importFromPath: ImportModule = (path) => import(pathToFileURL(resolve(path)).href);

const fulfillerSchema = z.object({
  name: z.string().min(1),
  version: z.number().int().positive(),
  source: z.string().refine((source) => URL.canParse(source), "pass import.meta.url"),
});

/**
 * Every contract and fulfiller the modules export. The same object exported twice, or
 * re-exported by another module, counts once; two objects with one name and version are a
 * problem, because the lockfile, and every run's population, tells them apart only by name and
 * version. One name at two versions is an earlier version kept beside the current one.
 */
export async function collect(
  modules: readonly string[],
  importModule: ImportModule,
): Promise<{ declared: Declared[]; problems: string[] }> {
  const problems: string[] = [];
  const byName = new Map<string, { object: unknown; declared: Declared }>();
  const clashes = new Map<string, string[]>();

  for (const module of modules) {
    let exports: Record<string, unknown>;
    try {
      exports = await importModule(module);
    } catch (error) {
      problems.push(`${module}: couldn't import it: ${(error as Error).message}`);
      continue;
    }
    for (const [exportName, value] of Object.entries(exports)) {
      const where = `${module}#${exportName}`;
      let declared: Declared;
      if (isContract(value)) {
        const { name, version, source } = value;
        const gaps = judgmentGaps(value);
        declared = {
          kind: "contract",
          name,
          version,
          source,
          where,
          ...(gaps.length === 0 ? {} : { gaps }),
        };
      } else if (isFulfiller(value)) {
        const { name, version, source } = value as unknown as Record<string, unknown>;
        const parsed = fulfillerSchema.safeParse({ name, version, source });
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          problems.push(
            `${where}: a fulfiller's ${issue?.path.join(".")} is invalid: ${issue?.message}`,
          );
          continue;
        }
        declared = { kind: "fulfiller", ...parsed.data, where };
      } else {
        continue;
      }
      const key = `${declared.kind} ${declared.name} ${declared.version}`;
      const first = byName.get(key);
      if (first === undefined) {
        byName.set(key, { object: value, declared });
      } else if (first.object !== value) {
        clashes.set(key, [...(clashes.get(key) ?? [first.declared.where]), where]);
      }
    }
  }

  for (const [key, wheres] of clashes) {
    const [kind, name, version] = key.split(" ");
    problems.push(
      `${wheres.length} ${kind}s are named "${name}" at version ${version}: ${wheres.join(", ")}`,
    );
    byName.delete(key);
  }
  return { declared: [...byName.values()].map((entry) => entry.declared), problems };
}

/**
 * Fulfillers defined in a contract's module, one problem each, and the entries of those modules.
 * Each fingerprint covers its module whole, so a change to either would raise both versions,
 * starting a new population for a fulfiller whose code didn't change, or for a contract whose
 * rules didn't.
 */
export function sharedModules(declared: readonly Declared[]): {
  readonly problems: string[];
  readonly shared: ReadonlySet<Declared>;
} {
  const contracts = new Map<string, Declared[]>();
  for (const entry of declared) {
    if (entry.kind !== "contract") continue;
    const module = moduleOf(entry.source);
    contracts.set(module, [...(contracts.get(module) ?? []), entry]);
  }
  const problems: string[] = [];
  const shared = new Set<Declared>();
  for (const entry of declared) {
    if (entry.kind !== "fulfiller") continue;
    for (const contract of contracts.get(moduleOf(entry.source)) ?? []) {
      problems.push(
        `fulfiller "${entry.name}" (${entry.where}) is defined in the module of contract "${contract.name}" (${contract.where}): a change to either would raise both versions, so keep them in separate files`,
      );
      shared.add(entry).add(contract);
    }
  }
  return { problems, shared };
}

/** The file a source URL names, through any link, or the URL as given when it names none. */
function moduleOf(source: string): string {
  try {
    return realpathSync(fileURLToPath(source));
  } catch {
    return source;
  }
}

/** Each judgment question's gaps, as `question "id" lacks …`. */
function judgmentGaps(contract: AnyContract): string[] {
  return Object.entries(contract.judgment?.questions ?? {}).flatMap(([id, question]) => {
    const gaps = questionGaps(question);
    return gaps.length === 0 ? [] : [`judgment question "${id}" lacks ${gaps.join(" and ")}`];
  });
}

function isFulfiller(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    FULFILLER_BRAND in value
  );
}

/** Fingerprints each declared entry from its source, keeping a failure as that entry's problem. */
export function measure(
  declared: readonly Declared[],
  fingerprint: (source: string, options: FingerprintOptions) => Fingerprint = fingerprintModule,
): Measured[] {
  // A fulfiller's fingerprint stops at the contracts checked beside it, whose own versions
  // cover them, and leaves out type-only imports.
  const contracts = new Map<string, string>();
  for (const entry of declared) {
    if (entry.kind !== "contract") continue;
    try {
      contracts.set(realpathSync(fileURLToPath(entry.source)), entry.name);
    } catch {
      // A contract whose source can't be found fails on its own entry.
    }
  }
  return declared.map((entry) => {
    try {
      const options = entry.kind === "fulfiller" ? { contracts, skipTypeOnly: true } : {};
      const { fingerprint: hash, sourceHash } = fingerprint(entry.source, options);
      return { ...entry, measured: { version: entry.version, fingerprint: hash, sourceHash } };
    } catch (error) {
      if (!(error instanceof FingerprintError)) throw error;
      return { ...entry, error: error.message };
    }
  });
}

export interface Reconciled {
  readonly problems: string[];
  readonly notes: string[];
  /** The lockfile to write, when anything could be recorded. */
  readonly next: Lockfile | undefined;
}

const SECTION = { contract: "contracts", fulfiller: "fulfillers" } as const;

/**
 * Holds each entry's version to its fingerprint in the lockfile. A changed fingerprint needs a
 * raised version, and versions never go down. With `write`, new entries, raised versions and
 * source that changed without changing code are recorded, but a changed fingerprint at an
 * unchanged version never is, so writing can't launder a missed bump.
 */
export function reconcile(options: {
  readonly lock: Lockfile | undefined;
  readonly lockPath: string;
  readonly installed: ParserIdentity;
  readonly entries: readonly Measured[];
  readonly write: boolean;
}): Reconciled {
  const { lock, lockPath, installed, entries, write } = options;
  const problems: string[] = [];
  const notes: string[] = [];

  if (
    lock !== undefined &&
    (lock.parser.name !== installed.name ||
      lock.parser.version !== installed.version ||
      lock.parser.scheme !== installed.scheme)
  ) {
    // Trees from different parsers or schemes can differ for the same code, so nothing compares.
    problems.push(
      `${lockPath} was written with ${method(lock.parser)}, but this is ${method(installed)}, and fingerprints taken differently don't compare; run stillpoint check --rehash, in a commit of its own`,
    );
    return { problems, notes, next: undefined };
  }

  const next: Lockfile = {
    parser: { name: installed.name, version: installed.version, scheme: installed.scheme },
    contracts: { ...lock?.contracts },
    fulfillers: { ...lock?.fulfillers },
  };
  const seen = new Set<string>();
  const { current, earlier } = byVersion(entries);

  for (const entry of current) {
    const label = `${entry.kind} "${entry.name}"`;
    const section = next[SECTION[entry.kind]];
    seen.add(`${entry.kind} ${entry.name}`);
    if (entry.error !== undefined) {
      problems.push(`${label} (${entry.where}): ${entry.error}`);
      continue;
    }
    for (const gap of entry.gaps ?? []) problems.push(`${label} (${entry.where}): ${gap}`);
    const now = entry.measured;
    const locked = lock?.[SECTION[entry.kind]][entry.name];

    if (locked === undefined) {
      if (write) {
        section[entry.name] = now;
        notes.push(`recorded ${label} at version ${now.version}`);
      } else {
        problems.push(`${label} isn't in ${lockPath}; run stillpoint check --write to record it`);
      }
    } else if (now.version < locked.version) {
      problems.push(
        `${label}: its version went down from ${locked.version} to ${now.version}; versions only rise`,
      );
    } else if (now.version === locked.version) {
      if (now.fingerprint !== locked.fingerprint) {
        problems.push(
          `${label}: its code changed but its version is still ${now.version}; raise its version`,
        );
      } else if (now.sourceHash !== locked.sourceHash) {
        // Only formatting or comments moved, or for a fulfiller a contract it imports, which
        // carries its own version. Recording it keeps the sourceHash true to the source, which a
        // parser upgrade's rehash needs to prove nothing else changed; until then it's a note,
        // so a comment never blocks a commit.
        const what =
          entry.kind === "fulfiller"
            ? "formatting, comments or a contract it imports"
            : "formatting or comments";
        if (write) {
          section[entry.name] = withEarlier(now, locked.earlier);
          notes.push(`recorded ${label}'s source, changed in ${what} only`);
        } else {
          notes.push(
            `${label}: its source changed in ${what} only, which needs no new version; stillpoint check --write records it, as a parser upgrade will need`,
          );
        }
      }
    } else if (write) {
      // The version it replaces is kept, so a module that still exports it is held to it.
      section[entry.name] = withEarlier(now, [
        ...(locked.earlier ?? []),
        { version: locked.version, fingerprint: locked.fingerprint, sourceHash: locked.sourceHash },
      ]);
      notes.push(
        now.fingerprint === locked.fingerprint
          ? `recorded ${label} at version ${now.version}, raised from ${locked.version} with no change to its code`
          : `recorded ${label} at version ${now.version}, raised from ${locked.version}`,
      );
    } else {
      // Unrecorded, the old fingerprint would stand at the new version, and a later change
      // at that version would pass for this raise.
      problems.push(
        `${label}: its version rose from ${locked.version} to ${now.version}; run stillpoint check --write to record it`,
      );
    }
  }

  for (const entry of earlier) {
    const label = `${entry.kind} "${entry.name}" at version ${entry.version}`;
    seen.add(`${entry.kind} ${entry.name}`);
    if (entry.error !== undefined) {
      problems.push(`${label} (${entry.where}): ${entry.error}`);
      continue;
    }
    const locked = lockedVersion(lock?.[SECTION[entry.kind]][entry.name], entry.version);
    if (locked === undefined) {
      // Recording it now would let any code stand for runs judged before it existed.
      problems.push(
        `${label} isn't in ${lockPath}, and a version is recorded only while it's the latest; an earlier version must be the code that was recorded`,
      );
    } else if (entry.measured.fingerprint !== locked.fingerprint) {
      problems.push(
        `${label}: its code changed, but a version a later one replaced is frozen; restore the code it was recorded with`,
      );
    } else if (entry.measured.sourceHash !== locked.sourceHash) {
      if (write) {
        const section = next[SECTION[entry.kind]];
        const held = section[entry.name];
        if (held !== undefined) {
          section[entry.name] = withEarlier(
            held,
            (held.earlier ?? []).map((version) =>
              version.version === entry.version ? entry.measured : version,
            ),
          );
        }
        notes.push(`recorded ${label}'s source, changed in formatting or comments only`);
      } else {
        notes.push(
          `${label}: its source changed in formatting or comments only, which keeps it frozen; stillpoint check --write records it`,
        );
      }
    }
  }

  for (const kind of ["contract", "fulfiller"] as const) {
    for (const name of Object.keys(lock?.[SECTION[kind]] ?? {})) {
      if (!seen.has(`${kind} ${name}`)) {
        notes.push(
          `note: ${kind} "${name}" wasn't among the modules checked, so its entry in ${lockPath} is kept as it is, with its version`,
        );
      }
    }
  }
  return { problems, notes, next: write ? next : undefined };
}

/**
 * Takes every fingerprint again with the installed parser, after an upgrade, and writes them with
 * its version. It refuses unless every entry's source is byte for byte what the lockfile
 * recorded, so an upgrade can't carry a rule change, and needs no version bumps. All or
 * nothing: a lockfile mixing two parsers' fingerprints would compare neither.
 */
export function rehash(options: {
  readonly lock: Lockfile | undefined;
  readonly lockPath: string;
  readonly installed: ParserIdentity;
  readonly entries: readonly Measured[];
}): Reconciled {
  const { lock, lockPath, installed, entries } = options;
  if (lock === undefined) {
    return {
      problems: [`${lockPath} doesn't exist, so there's nothing to rehash`],
      notes: [],
      next: undefined,
    };
  }
  const problems: string[] = [];
  const notes: string[] = [];
  const changed: string[] = [];
  const next: Lockfile = {
    parser: { name: installed.name, version: installed.version, scheme: installed.scheme },
    contracts: { ...lock.contracts },
    fulfillers: { ...lock.fulfillers },
  };
  const seen = new Set<string>();

  const { current, earlier } = byVersion(entries);
  for (const entry of current) {
    const label = `${entry.kind} "${entry.name}"`;
    seen.add(`${entry.kind} ${entry.name}`);
    const locked = lock[SECTION[entry.kind]][entry.name];
    if (entry.error !== undefined) {
      problems.push(`${label} (${entry.where}): ${entry.error}`);
    } else if (locked === undefined) {
      problems.push(
        `${label} isn't in ${lockPath}; record it with stillpoint check --write in its own commit, not with the upgrade`,
      );
    } else if (entry.measured.sourceHash !== locked.sourceHash) {
      changed.push(label);
    } else if (entry.measured.version !== locked.version) {
      problems.push(
        `${label}: its version is ${entry.measured.version}, but ${lockPath} has ${locked.version}`,
      );
    } else {
      next[SECTION[entry.kind]][entry.name] = withEarlier(entry.measured, locked.earlier);
    }
  }
  for (const entry of earlier) {
    const label = `${entry.kind} "${entry.name}" at version ${entry.version}`;
    seen.add(`${entry.kind} ${entry.name}`);
    const section = next[SECTION[entry.kind]];
    const held = section[entry.name];
    const locked = lockedVersion(lock[SECTION[entry.kind]][entry.name], entry.version);
    if (entry.error !== undefined) {
      problems.push(`${label} (${entry.where}): ${entry.error}`);
    } else if (held === undefined || locked === undefined || locked.version === held.version) {
      problems.push(`${label} isn't an earlier version in ${lockPath}`);
    } else if (entry.measured.sourceHash !== locked.sourceHash) {
      changed.push(label);
    } else {
      section[entry.name] = withEarlier(
        held,
        (held.earlier ?? []).map((version) =>
          version.version === entry.version ? entry.measured : version,
        ),
      );
    }
  }
  if (changed.length > 0) {
    problems.push(
      `refusing to rehash: the source of ${changed.join(", ")} changed since ${lockPath} was written; with the old parser installed, commit that change with stillpoint check --write first, then upgrade in a commit of its own, with no rule changes`,
    );
  }

  for (const kind of ["contract", "fulfiller"] as const) {
    for (const name of Object.keys(lock[SECTION[kind]])) {
      if (!seen.has(`${kind} ${name}`)) {
        // Kept as it was: should it come back, its old fingerprint can only fail to match and
        // ask for a new version, never pass a change.
        notes.push(
          `note: ${kind} "${name}" wasn't among the modules checked, so its entry in ${lockPath} keeps its old fingerprint`,
        );
      }
    }
  }
  if (problems.length > 0) return { problems, notes, next: undefined };
  notes.unshift(
    `rehashed ${entries.length} ${entries.length === 1 ? "entry" : "entries"} with ${method(installed)}, replacing ${method(lock.parser)}`,
  );
  return { problems, notes, next };
}

/**
 * Each kind and name's highest version, which the lockfile's entry holds and which may rise,
 * apart from the lower versions exported beside it, which the entry keeps frozen; each in kind,
 * name and version order.
 */
function byVersion(entries: readonly Measured[]): { current: Measured[]; earlier: Measured[] } {
  const sorted = [...entries].sort(
    (a, b) =>
      (a.kind !== b.kind ? (a.kind < b.kind ? -1 : 1) : 0) ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) ||
      a.version - b.version,
  );
  const highest = new Map<string, number>();
  for (const entry of sorted) highest.set(`${entry.kind} ${entry.name}`, entry.version);
  const current: Measured[] = [];
  const earlier: Measured[] = [];
  for (const entry of sorted) {
    const top = highest.get(`${entry.kind} ${entry.name}`) === entry.version;
    (top ? current : earlier).push(entry);
  }
  return { current, earlier };
}

/** An entry with the versions it replaced, oldest first, left out when there are none. */
function withEarlier(
  entry: LockedVersion,
  earlier: readonly LockedVersion[] | undefined,
): LockEntry {
  const { version, fingerprint, sourceHash } = entry;
  if (earlier === undefined || earlier.length === 0) return { version, fingerprint, sourceHash };
  return {
    version,
    fingerprint,
    sourceHash,
    earlier: [...earlier].sort((a, b) => a.version - b.version),
  };
}

/** The check command: collect, fingerprint, reconcile or rehash, and write the lockfile if asked. */
export async function runCheck(options: {
  readonly modules: readonly string[];
  readonly lock: string;
  readonly write: boolean;
  readonly rehash: boolean;
  /** A git revision whose lockfile this one is held against, for the upgrade guard. */
  readonly since?: string;
  readonly importModule: ImportModule;
  readonly readAtRevision?: ReadAtRevision;
}): Promise<{ problems: string[]; notes: string[]; checked: Measured[] }> {
  if (options.write && options.rehash) {
    return {
      problems: ["--write and --rehash go in separate commits; give one"],
      notes: [],
      checked: [],
    };
  }
  const collected = await collect(options.modules, options.importModule);
  const { problems } = collected;
  if (collected.declared.length === 0 && problems.length === 0) {
    problems.push(`${options.modules.join(", ")} export no contracts or fulfillers`);
  }
  // Left unrecorded, so moving them apart later records each as new, with no version to raise.
  const { problems: sharing, shared } = sharedModules(collected.declared);
  problems.push(...sharing);
  const entries = measure(collected.declared.filter((entry) => !shared.has(entry)));
  const lock = readLockfile(options.lock);
  const installed = installedParser();
  const result = options.rehash
    ? rehash({ lock, lockPath: options.lock, installed, entries })
    : reconcile({ lock, lockPath: options.lock, installed, entries, write: options.write });
  const notes = [...result.notes];
  if (options.since !== undefined) {
    const guard = guardUpgrade({
      since: options.since,
      base: (options.readAtRevision ?? readWithGit)(
        options.since,
        relative(process.cwd(), resolve(options.lock)),
      ),
      lockPath: options.lock,
      now: (result.next ?? lock)?.parser,
      entries,
    });
    problems.push(...guard.problems);
    notes.push(...guard.notes);
  }
  // A rehash writes all or nothing, so a module it couldn't read stops it too.
  const next = options.rehash && problems.length > 0 ? undefined : result.next;
  if (next !== undefined && writeIfChanged(options.lock, next)) {
    notes.push(`wrote ${options.lock}`);
  }
  return { problems: [...problems, ...result.problems], notes, checked: entries };
}

/**
 * A parser or scheme upgrade lands in a commit of its own: when the lockfile's method differs
 * from the one at `since`, no entry's source may have moved since then and none may be new, so
 * every fingerprint that changed in the commit changed only because of how it was taken.
 */
export function guardUpgrade(options: {
  readonly since: string;
  readonly base: ReturnType<ReadAtRevision>;
  readonly lockPath: string;
  readonly now: ParserIdentity | undefined;
  readonly entries: readonly Measured[];
}): { problems: string[]; notes: string[] } {
  const { since, base, lockPath, now, entries } = options;
  if (base.kind === "no-revision") {
    return { problems: [], notes: [`there's no revision ${since}, so no upgrade guard ran`] };
  }
  if (base.kind === "absent" || now === undefined) return { problems: [], notes: [] };
  const before = parseLockfile(base.text, `${lockPath} at ${since}`);
  const same =
    before.parser.name === now.name &&
    before.parser.version === now.version &&
    before.parser.scheme === now.scheme;
  if (same) return { problems: [], notes: [] };
  const moved = entries
    .filter((entry) => {
      // One that couldn't be fingerprinted is already a problem of its own.
      if (entry.error !== undefined) return false;
      const was = lockedVersion(before[SECTION[entry.kind]][entry.name], entry.version);
      return was === undefined || was.sourceHash !== entry.measured.sourceHash;
    })
    .map((entry) => `${entry.kind} "${entry.name}"`);
  if (moved.length === 0) return { problems: [], notes: [] };
  return {
    problems: [
      `${lockPath} moved from ${method(before.parser)} to ${method(now)} since ${since}, so this change can't also change fingerprinted code, but ${moved.join(", ")} changed or is new; commit the upgrade on its own`,
    ],
    notes: [],
  };
}

function writeIfChanged(path: string, lock: Lockfile): boolean {
  const text = formatLockfile(lock);
  let current: string | undefined;
  try {
    current = readFileSync(path, "utf8");
  } catch {
    current = undefined;
  }
  if (current === text) return false;
  writeFileSync(path, text);
  return true;
}

/** A fingerprinting method as a person reads it: `@babel/parser 8.1.5, scheme 1`. */
function method(parser: ParserIdentity): string {
  return `${parser.name} ${parser.version}, scheme ${parser.scheme}`;
}
