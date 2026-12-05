import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { isContract } from "../contract/index.ts";
import {
  type Fingerprint,
  FingerprintError,
  fingerprintModule,
  installedParser,
  type ParserIdentity,
} from "../fingerprint/index.ts";
import { formatLockfile, type LockEntry, type Lockfile, readLockfile } from "./lockfile.ts";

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
}

/** A declared entry with its fingerprint, or why it couldn't be taken. */
export type Measured = Declared &
  ({ readonly measured: LockEntry; readonly error?: never } | { readonly error: string });

export type ImportModule = (path: string) => Promise<Record<string, unknown>>;

export const importFromPath: ImportModule = (path) => import(pathToFileURL(resolve(path)).href);

const fulfillerSchema = z.object({
  name: z.string().min(1),
  version: z.number().int().positive(),
  source: z.string().refine((source) => URL.canParse(source), "pass import.meta.url"),
});

/**
 * Every contract and fulfiller the modules export. The same object exported twice, or
 * re-exported by another module, counts once; two objects with one name are a problem, because
 * the lockfile, and every run's population, tells them apart only by name.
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
        declared = { kind: "contract", name, version, source, where };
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
      const key = `${declared.kind} ${declared.name}`;
      const first = byName.get(key);
      if (first === undefined) {
        byName.set(key, { object: value, declared });
      } else if (first.object !== value) {
        clashes.set(key, [...(clashes.get(key) ?? [first.declared.where]), where]);
      }
    }
  }

  for (const [key, wheres] of clashes) {
    const [kind, name] = key.split(" ");
    problems.push(`${wheres.length} ${kind}s are named "${name}": ${wheres.join(", ")}`);
    byName.delete(key);
  }
  return { declared: [...byName.values()].map((entry) => entry.declared), problems };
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
  fingerprint: (source: string) => Fingerprint = fingerprintModule,
): Measured[] {
  return declared.map((entry) => {
    try {
      const { fingerprint: hash, sourceHash } = fingerprint(entry.source);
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
    (lock.parser.name !== installed.name || lock.parser.version !== installed.version)
  ) {
    // Trees from different parsers can differ for the same code, so nothing compares.
    problems.push(
      `${lockPath} was written with ${lock.parser.name} ${lock.parser.version}, but ${installed.name} ${installed.version} is installed, and fingerprints from different parsers don't compare`,
    );
    return { problems, notes, next: undefined };
  }

  const next: Lockfile = {
    parser: { name: installed.name, version: installed.version },
    contracts: { ...lock?.contracts },
    fulfillers: { ...lock?.fulfillers },
  };
  const sorted = [...entries].sort((a, b) =>
    a.kind !== b.kind ? (a.kind < b.kind ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const seen = new Set<string>();

  for (const entry of sorted) {
    const label = `${entry.kind} "${entry.name}"`;
    const section = next[SECTION[entry.kind]];
    seen.add(`${entry.kind} ${entry.name}`);
    if (entry.error !== undefined) {
      problems.push(`${label} (${entry.where}): ${entry.error}`);
      continue;
    }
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
        // Only formatting or comments moved. Recording it keeps every sourceHash true to the
        // committed source, which is what lets a parser upgrade prove nothing else changed.
        if (write) {
          section[entry.name] = now;
          notes.push(`recorded ${label}'s source, changed in formatting or comments only`);
        } else {
          problems.push(
            `${label}: its source changed in formatting or comments only, so it needs no new version; run stillpoint check --write to record it`,
          );
        }
      }
    } else if (write) {
      section[entry.name] = now;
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

  for (const kind of ["contract", "fulfiller"] as const) {
    for (const name of Object.keys(lock?.[SECTION[kind]] ?? {})) {
      if (!seen.has(`${kind} ${name}`)) {
        notes.push(
          `${kind} "${name}" is in ${lockPath} but no module checked exports it; its entry stays, so its version can't start over`,
        );
      }
    }
  }
  return { problems, notes, next: write ? next : undefined };
}

/** The check command: collect, fingerprint, reconcile, and write the lockfile if asked. */
export async function runCheck(options: {
  readonly modules: readonly string[];
  readonly lock: string;
  readonly write: boolean;
  readonly importModule: ImportModule;
}): Promise<{ problems: string[]; notes: string[]; checked: Measured[] }> {
  const { declared, problems } = await collect(options.modules, options.importModule);
  if (declared.length === 0 && problems.length === 0) {
    problems.push(`${options.modules.join(", ")} export no contracts or fulfillers`);
  }
  const entries = measure(declared);
  const reconciled = reconcile({
    lock: readLockfile(options.lock),
    lockPath: options.lock,
    installed: installedParser(),
    entries,
    write: options.write,
  });
  const notes = [...reconciled.notes];
  if (reconciled.next !== undefined && writeIfChanged(options.lock, reconciled.next)) {
    notes.push(`wrote ${options.lock}`);
  }
  return { problems: [...problems, ...reconciled.problems], notes, checked: entries };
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
