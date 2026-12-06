import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type AnyContract,
  type Fixture,
  fixtureSchema,
  type GoldenOffer,
  goldenOfferSchema,
  isContract,
} from "stillpoint";
import { type ZodType, z } from "zod";

/** One golden offer and the id it's known by: its file name without `.json`. */
export interface GoldenCase {
  readonly id: string;
  readonly golden: GoldenOffer;
}

/** One example folder, loaded and parsed. */
export interface Example {
  /** The folder's name, which may differ from the contract's. */
  readonly name: string;
  readonly contract: AnyContract;
  readonly fixtures: ReadonlyMap<string, Fixture>;
  /** Sorted by id, so every run walks them in the same order. */
  readonly golden: readonly GoldenCase[];
}

/**
 * Loads every example under `root`: each subfolder holds `contract.ts` exporting `contract`,
 * `fixtures/<id>.json` and `golden/<id>.json`. A folder without a contract is an error rather
 * than skipped, so a misnamed example can't drop out of the evals unnoticed.
 */
export async function loadExamples(root: string | URL): Promise<Example[]> {
  const dir = typeof root === "string" ? root : fileURLToPath(root);
  const entries = await readdir(dir, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(byCodePoint);
  if (names.length === 0) throw new Error(`No examples under ${dir}.`);
  return Promise.all(names.map((name) => loadExample(join(dir, name))));
}

export async function loadExample(dir: string): Promise<Example> {
  const name = dir.split(/[\\/]/).at(-1) ?? dir;
  const contract = await importContract(join(dir, "contract.ts"));
  const fixtures = new Map(
    (await readFolder(join(dir, "fixtures"), fixtureSchema)).map(({ id, value }) => [id, value]),
  );
  const golden = (await readFolder(join(dir, "golden"), goldenOfferSchema)).map(
    ({ id, value, file }) => {
      if (!fixtures.has(value.fixture)) {
        throw new Error(`${display(file)}: fixture "${value.fixture}" has no file in fixtures/.`);
      }
      return { id, golden: value };
    },
  );
  return { name, contract, fixtures, golden };
}

/**
 * Every contract the examples define: each example's current contract, then the earlier
 * versions it keeps frozen in `v<N>/contract.ts`, so a run is judged again by the version it ran
 * under. A frozen folder that holds another contract, or a version its name doesn't say, is an
 * error.
 */
export async function loadContracts(root: string | URL): Promise<AnyContract[]> {
  const dir = typeof root === "string" ? root : fileURLToPath(root);
  const examples = await loadExamples(dir);
  const contracts: AnyContract[] = [];
  for (const example of examples) {
    contracts.push(example.contract);
    const folder = join(dir, example.name);
    const frozen = (await readdir(folder, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^v\d+$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    for (const name of frozen) {
      const file = join(folder, name, "contract.ts");
      const contract = await importContract(file);
      if (contract.name !== example.contract.name || `v${contract.version}` !== name) {
        throw new Error(
          `${display(file)}: holds ${contract.name} version ${contract.version}, not ${example.contract.name} ${name}.`,
        );
      }
      if (contract.version >= example.contract.version) {
        throw new Error(
          `${display(file)}: version ${contract.version} isn't earlier than the current ${example.contract.version}.`,
        );
      }
      contracts.push(contract);
    }
  }
  return contracts;
}

async function importContract(file: string): Promise<AnyContract> {
  let module: { contract?: unknown };
  try {
    module = await import(pathToFileURL(file).href);
  } catch (error) {
    throw new Error(`${display(file)}: can't be imported: ${String(error)}`, { cause: error });
  }
  const { contract } = module;
  // A definition exported without defineContract has skipped its checks, so it's refused.
  if (!isContract(contract)) {
    throw new Error(`${display(file)}: must export \`contract\`, made with defineContract.`);
  }
  return contract;
}

async function readFolder<S extends ZodType>(
  dir: string,
  schema: S,
): Promise<{ id: string; file: string; value: z.output<S> }[]> {
  const files = (await readdir(dir)).filter((file) => file.endsWith(".json")).sort(byCodePoint);
  return Promise.all(
    files.map(async (file) => {
      const path = join(dir, file);
      return {
        id: file.slice(0, -".json".length),
        file: path,
        value: await readJson(path, schema),
      };
    }),
  );
}

/** Reads one file in one of the eval formats; any error names the file. */
export async function readJson<S extends ZodType>(file: string, schema: S): Promise<z.output<S>> {
  let data: unknown;
  try {
    data = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${display(file)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`${display(file)}:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

function display(file: string): string {
  return relative(process.cwd(), file);
}

/** Locale-free ordering, so ids sort the same on every machine. */
export function byCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
