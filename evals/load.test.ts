import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadContracts, loadExample, loadExamples } from "./load.ts";

const toyRoot = fileURLToPath(new URL("./toy/examples/", import.meta.url));
const toyContract = new URL("./toy/examples/order/contract.ts", import.meta.url).href;

describe("loadExamples", () => {
  it("loads each example's contract, fixtures and golden offers, sorted by id", async () => {
    const [toy, ...others] = await loadExamples(toyRoot);
    expect(others).toEqual([]);
    expect(toy?.name).toBe("order");
    expect(toy?.contract.name).toBe("toy_order");
    expect([...(toy?.fixtures.keys() ?? [])]).toEqual([
      "order-001",
      "order-002",
      "order-003",
      "order-004",
    ]);
    const ids = toy?.golden.map((g) => g.id) ?? [];
    expect(ids).toHaveLength(13);
    expect(ids).toEqual([...ids].sort());
    // Defaults from the golden-offer schema are applied.
    expect(toy?.golden.find((g) => g.id === "settled-small-order")?.golden.submit).toBe("complete");
  });

  it("takes the root as a URL too", async () => {
    expect(await loadExamples(new URL("./toy/examples/", import.meta.url))).toHaveLength(1);
  });
});

// Broken copies of the toy, written outside the repo, whose contract re-exports the toy's.
describe("loadExample errors", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "evals-"));
    await cp(join(toyRoot, "order", "fixtures"), join(dir, "fixtures"), { recursive: true });
    await cp(join(toyRoot, "order", "golden"), join(dir, "golden"), { recursive: true });
    await writeFile(join(dir, "contract.ts"), `export { contract } from "${toyContract}";\n`);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("loads an intact copy", async () => {
    expect((await loadExample(dir)).golden).toHaveLength(13);
  });

  it("names a golden file that isn't JSON", async () => {
    await writeFile(join(dir, "golden", "settled-small-order.json"), "{ not json");
    await expect(loadExample(dir)).rejects.toThrow(/golden[\\/]settled-small-order\.json: /);
  });

  it("names a golden file its schema rejects, with the issue", async () => {
    await writeFile(
      join(dir, "golden", "settled-small-order.json"),
      JSON.stringify({ description: "x", fixture: "order-001", offer: { values: {} }, expect: {} }),
    );
    await expect(loadExample(dir)).rejects.toThrow(
      /golden[\\/]settled-small-order\.json:\n[\s\S]*expected/,
    );
  });

  it("names a fixture file its schema rejects", async () => {
    await writeFile(join(dir, "fixtures", "order-001.json"), JSON.stringify({ description: "x" }));
    await expect(loadExample(dir)).rejects.toThrow(/fixtures[\\/]order-001\.json:\n/);
  });

  it("names a golden offer whose fixture has no file", async () => {
    await rm(join(dir, "fixtures", "order-004.json"));
    await expect(loadExample(dir)).rejects.toThrow(
      /golden[\\/]review-as-is-clean\.json: fixture "order-004" has no file/,
    );
  });

  it("refuses a contract module without a defineContract result", async () => {
    await writeFile(join(dir, "contract.ts"), "export const contract = { name: 'x' };\n");
    await expect(loadExample(dir)).rejects.toThrow(/contract\.ts: must export `contract`/);
  });

  it("refuses a folder with no contract", async () => {
    await rm(join(dir, "contract.ts"));
    await expect(loadExample(dir)).rejects.toThrow(/contract\.ts: can't be imported/);
  });
});

describe("loadContracts", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "evals-"));
    await cp(join(toyRoot, "order"), join(root, "order"), { recursive: true });
    await writeFile(
      join(root, "order", "contract.ts"),
      `export { contract } from "${toyContract}";\n`,
    );
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("loads each example's current contract, and nothing more when none is frozen", async () => {
    const contracts = await loadContracts(root);
    expect(contracts.map(({ name, version }) => `${name}@${version}`)).toEqual(["toy_order@1"]);
  });

  it("loads the frozen versions the examples keep, after each current contract", async () => {
    const contracts = await loadContracts(new URL("../examples/", import.meta.url));
    const invoices = contracts.filter((contract) => contract.name === "invoice_from_po");
    expect(invoices.map((contract) => contract.version)).toEqual([2, 1]);
  });

  it("refuses a frozen folder that holds another version, or one not earlier than the current", async () => {
    await mkdir(join(root, "order", "v3"));
    await writeFile(
      join(root, "order", "v3", "contract.ts"),
      `export { contract } from "${toyContract}";\n`,
    );
    await expect(loadContracts(root)).rejects.toThrow(
      /v3[\\/]contract\.ts: holds toy_order version 1, not toy_order v3\./,
    );
    await rm(join(root, "order", "v3"), { recursive: true });
    await mkdir(join(root, "order", "v1"));
    await writeFile(
      join(root, "order", "v1", "contract.ts"),
      `export { contract } from "${toyContract}";\n`,
    );
    await expect(loadContracts(root)).rejects.toThrow(
      /v1[\\/]contract\.ts: version 1 isn't earlier than the current 1\./,
    );
  });
});
