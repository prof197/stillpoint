import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { choice, defineContract } from "../contract/index.ts";
import { FINGERPRINT_SCHEME, installedParser } from "../fingerprint/index.ts";
import { FULFILLER_BRAND } from "./check.ts";
import { createHandlers } from "./create.ts";
import { CommandFailure } from "./handlers.ts";
import { type AtRevision, gitIn } from "./revision.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** A folder of synthetic sources and a lockfile path in it. */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), "stillpoint-check-"));
  roots.push(root);
  return {
    root,
    lock: join(root, "stillpoint.lock.json"),
    /** Writes a source file and returns its URL, as `import.meta.url` would be. */
    source(path: string, text: string): string {
      writeFileSync(join(root, path), text);
      return pathToFileURL(join(root, path)).href;
    },
  };
}

function contract(name: string, version: number, source: string) {
  return defineContract({
    name,
    version,
    source,
    description: "A synthetic contract.",
    input: z.object({}),
    fields: {},
    checks: [],
  });
}

function fulfiller(name: string, version: number, source: string) {
  return { name, version, source, configuration: { model: "model-a" }, [FULFILLER_BRAND]: true };
}

/** Runs check over modules built in memory, keyed by the path a person would pass. */
async function check(
  modules: Record<string, Record<string, unknown>>,
  lock: string,
  write = false,
  rehash = false,
  since?: { revision: string; base: AtRevision },
): Promise<{ lines: string[]; problems: readonly string[] }> {
  const lines: string[] = [];
  const handlers = createHandlers({
    openReview: noLedger,
    readAtRevision: (revision) => {
      if (revision !== since?.revision) throw new Error(`unexpected revision ${revision}`);
      return since.base;
    },
    output: { out: (line) => lines.push(line), err: (line) => lines.push(`ERR ${line}`) },
    importModule: async (module) => {
      const exports = modules[module];
      if (exports === undefined) throw new Error(`Cannot find module '${module}'`);
      return exports;
    },
  });
  try {
    await handlers.check({
      modules: Object.keys(modules),
      lock,
      write,
      rehash,
      ...(since === undefined ? {} : { since: since.revision }),
    });
    return { lines, problems: [] };
  } catch (error) {
    if (!(error instanceof CommandFailure)) throw error;
    return { lines, problems: error.problems };
  }
}

function noLedger(): never {
  throw new Error("check opens no ledger");
}

const RULES = "export const limit = 100;\n";
// A fulfiller's own module: one defined beside a contract would share its fingerprint.
const BOT = 'export const model = "model-a";\n';

describe("stillpoint check", () => {
  it("fails on entries the lockfile lacks, and --write records them, sorted", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const modules = {
      "rules.ts": {
        order: contract("order_total", 1, src),
        filler: fulfiller("order_bot", 2, ws.source("bot.ts", BOT)),
      },
    };

    const first = await check(modules, ws.lock);
    expect(first.problems).toEqual([
      `contract "order_total" isn't in ${ws.lock}; run stillpoint check --write to record it`,
      `fulfiller "order_bot" isn't in ${ws.lock}; run stillpoint check --write to record it`,
    ]);

    const written = await check(modules, ws.lock, true);
    expect(written.problems).toEqual([]);
    expect(written.lines).toEqual([
      'recorded contract "order_total" at version 1',
      'recorded fulfiller "order_bot" at version 2',
      `wrote ${ws.lock}`,
      `1 contract and 1 fulfiller match ${ws.lock}.`,
    ]);
    const text = readFileSync(ws.lock, "utf8");
    const lock = JSON.parse(text);
    expect(Object.keys(lock)).toEqual(["contracts", "fulfillers", "parser"]);
    expect(Object.keys(lock.contracts.order_total)).toEqual([
      "fingerprint",
      "sourceHash",
      "version",
    ]);
    expect(lock.parser).toEqual(installedParser());
    expect(text).toBe(`${JSON.stringify(lock, null, 2)}\n`);

    expect(await check(modules, ws.lock)).toEqual({
      lines: [`1 contract and 1 fulfiller match ${ws.lock}.`],
      problems: [],
    });
  });

  it("fails when the code changed and the version didn't, and --write won't record it", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    await check({ "rules.ts": { order: contract("order_total", 1, src) } }, ws.lock, true);
    const before = readFileSync(ws.lock, "utf8");

    ws.source("rules.ts", RULES.replace("100", "200"));
    for (const write of [false, true]) {
      const { problems } = await check(
        { "rules.ts": { order: contract("order_total", 1, src) } },
        ws.lock,
        write,
      );
      expect(problems).toEqual([
        'contract "order_total": its code changed but its version is still 1; raise its version',
      ]);
      expect(readFileSync(ws.lock, "utf8")).toBe(before);
    }
  });

  it("asks for --write when a version rose, and records it, noting a raise with no code change", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    await check({ "rules.ts": { order: contract("order_total", 1, src) } }, ws.lock, true);

    ws.source("rules.ts", RULES.replace("100", "200"));
    const raised = { "rules.ts": { order: contract("order_total", 2, src) } };
    expect((await check(raised, ws.lock)).problems).toEqual([
      'contract "order_total": its version rose from 1 to 2; run stillpoint check --write to record it',
    ]);
    expect((await check(raised, ws.lock, true)).lines[0]).toBe(
      'recorded contract "order_total" at version 2, raised from 1',
    );

    const bumpedOnly = await check(
      { "rules.ts": { order: contract("order_total", 3, src) } },
      ws.lock,
      true,
    );
    expect(bumpedOnly.problems).toEqual([]);
    expect(bumpedOnly.lines[0]).toBe(
      'recorded contract "order_total" at version 3, raised from 2 with no change to its code',
    );
  });

  it("fails when a version goes down, with or without --write", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    await check({ "rules.ts": { order: contract("order_total", 3, src) } }, ws.lock, true);
    for (const write of [false, true]) {
      const lowered = { "rules.ts": { order: contract("order_total", 2, src) } };
      expect((await check(lowered, ws.lock, write)).problems).toEqual([
        'contract "order_total": its version went down from 3 to 2; versions only rise',
      ]);
    }
  });

  it("passes formatting or comments with a note, and records the source with --write", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const modules = { "rules.ts": { order: contract("order_total", 1, src) } };
    await check(modules, ws.lock, true);

    ws.source("rules.ts", `// The order limit.\nexport const limit = 1_00\n`);
    const unrecorded = await check(modules, ws.lock);
    expect(unrecorded.problems).toEqual([]);
    expect(unrecorded.lines).toContain(
      'contract "order_total": its source changed in formatting or comments only, which needs no new version; stillpoint check --write records it, as a parser upgrade will need',
    );
    const written = await check(modules, ws.lock, true);
    expect(written.problems).toEqual([]);
    expect(written.lines[0]).toBe(
      `recorded contract "order_total"'s source, changed in formatting or comments only`,
    );
    expect((await check(modules, ws.lock)).problems).toEqual([]);
  });

  it("fails when two exports share a name, but not on one export seen twice", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const order = contract("order_total", 1, src);
    const shared = await check(
      { "a.ts": { order, alias: order }, "b.ts": { order } },
      ws.lock,
      true,
    );
    expect(shared.problems).toEqual([]);

    const clash = await check(
      {
        "a.ts": { order, bot: fulfiller("order_total", 1, ws.source("bot.ts", BOT)) },
        "b.ts": { other: contract("order_total", 1, src), again: contract("order_total", 1, src) },
      },
      ws.lock,
    );
    expect(clash.problems).toEqual([
      '3 contracts are named "order_total" at version 1: a.ts#order, b.ts#other, b.ts#again',
      `fulfiller "order_total" isn't in ${ws.lock}; run stillpoint check --write to record it`,
    ]);
  });

  it("keeps a replaced version frozen, so a module may export it beside the latest, unchanged", async () => {
    const ws = workspace();
    const v1 = ws.source("v1.ts", RULES);
    await check({ "v1.ts": { order: contract("order_total", 1, v1) } }, ws.lock, true);
    const recorded = JSON.parse(readFileSync(ws.lock, "utf8")).contracts.order_total;

    const v2 = ws.source("v2.ts", RULES.replace("100", "200"));
    const both = {
      "v1.ts": { order: contract("order_total", 1, v1) },
      "v2.ts": { order: contract("order_total", 2, v2) },
    };
    expect((await check(both, ws.lock)).problems).toEqual([
      'contract "order_total": its version rose from 1 to 2; run stillpoint check --write to record it',
    ]);
    const raised = await check(both, ws.lock, true);
    expect(raised.problems).toEqual([]);
    expect(raised.lines.at(-1)).toBe(`2 contracts and 0 fulfillers match ${ws.lock}.`);
    const entry = JSON.parse(readFileSync(ws.lock, "utf8")).contracts.order_total;
    expect(entry.version).toBe(2);
    expect(entry.earlier).toEqual([recorded]);
    expect((await check(both, ws.lock)).problems).toEqual([]);

    ws.source("v1.ts", `// Kept for the runs it judged.\n${RULES}`);
    const commented = await check(both, ws.lock);
    expect(commented.problems).toEqual([]);
    expect(commented.lines).toContain(
      'contract "order_total" at version 1: its source changed in formatting or comments only, which keeps it frozen; stillpoint check --write records it',
    );
    expect((await check(both, ws.lock, true)).lines[0]).toBe(
      'recorded contract "order_total" at version 1\'s source, changed in formatting or comments only',
    );
    expect((await check(both, ws.lock)).problems).toEqual([]);

    ws.source("v1.ts", RULES.replace("100", "150"));
    for (const write of [false, true]) {
      expect((await check(both, ws.lock, write)).problems).toEqual([
        'contract "order_total" at version 1: its code changed, but a version a later one replaced is frozen; restore the code it was recorded with',
      ]);
    }

    const v3 = ws.source("v3.ts", RULES.replace("100", "300"));
    ws.source("v1.ts", RULES);
    const three = { ...both, "v3.ts": { order: contract("order_total", 3, v3) } };
    expect((await check(three, ws.lock, true)).problems).toEqual([]);
    expect(
      JSON.parse(readFileSync(ws.lock, "utf8")).contracts.order_total.earlier.map(
        (version: { version: number }) => version.version,
      ),
    ).toEqual([1, 2]);
    expect((await check({ "v3.ts": three["v3.ts"] }, ws.lock)).problems).toEqual([]);
  });

  it("refuses a current version's question without criteria or choice definitions, never a frozen one's", async () => {
    const ws = workspace();
    const judged = (version: number, source: string, question: Record<string, unknown>) =>
      defineContract({
        name: "judged_note",
        version,
        source,
        description: "A synthetic contract with a judgment.",
        input: z.object({}),
        fields: { note: { kind: "derived", schema: z.string() } },
        checks: [],
        judgment: {
          model: { provider: "anthropic", id: "model-a" },
          questions: { tone: { ask: "Which tone?", covers: ["note"], ...question } },
          judge: () => [],
        },
      } as unknown as Parameters<typeof defineContract>[0]);
    const bare = { answer: z.enum(["formal", "plain"]) };
    const v1 = ws.source("v1.ts", RULES);
    const first = { "v1.ts": { judged: judged(1, v1, bare) } };
    expect((await check(first, ws.lock, true)).problems).toEqual([
      'contract "judged_note" (v1.ts#judged): judgment question "tone" lacks written criteria and a definition for each choice (declare it with choice())',
    ]);

    const declared = {
      criteria: "Judge the greeting and the sign-off.",
      answer: choice({ formal: "Titles and surnames.", plain: "First names." }),
    };
    // The gap doesn't stop --write recording its fingerprint; once version 2 replaces it,
    // version 1 is frozen as recorded, without either.
    const v2 = ws.source("v2.ts", RULES.replace("100", "200"));
    const both = { ...first, "v2.ts": { judged: judged(2, v2, declared) } };
    expect((await check(both, ws.lock, true)).problems).toEqual([]);
    expect((await check(both, ws.lock)).problems).toEqual([]);
  });

  it("refuses an earlier version the lockfile never recorded, with or without --write", async () => {
    const ws = workspace();
    const v1 = ws.source("v1.ts", RULES);
    await check({ "v1.ts": { order: contract("order_total", 1, v1) } }, ws.lock, true);
    const modules = {
      "v2.ts": { order: contract("order_total", 2, ws.source("v2.ts", RULES.replace("1", "2"))) },
      "v3.ts": { order: contract("order_total", 3, ws.source("v3.ts", RULES.replace("1", "3"))) },
    };
    for (const write of [false, true]) {
      expect((await check(modules, ws.lock, write)).problems).toContain(
        `contract "order_total" at version 2 isn't in ${ws.lock}, and a version is recorded only while it's the latest; an earlier version must be the code that was recorded`,
      );
    }
  });

  it("refuses a lockfile from another parser version or scheme, and writes nothing", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const modules = { "rules.ts": { order: contract("order_total", 1, src) } };
    await check(modules, ws.lock, true);
    const lock = JSON.parse(readFileSync(ws.lock, "utf8"));
    const { version } = installedParser();
    const scheme = FINGERPRINT_SCHEME;
    for (const [parser, was] of [
      [{ ...lock.parser, version: "8.0.0" }, `@babel/parser 8.0.0, scheme ${scheme}`],
      [{ ...lock.parser, scheme: scheme + 1 }, `@babel/parser ${version}, scheme ${scheme + 1}`],
    ] as const) {
      const old = `${JSON.stringify({ ...lock, parser }, null, 2)}\n`;
      writeFileSync(ws.lock, old);
      for (const write of [false, true]) {
        expect((await check(modules, ws.lock, write)).problems).toEqual([
          `${ws.lock} was written with ${was}, but this is @babel/parser ${version}, scheme ${scheme}, and fingerprints taken differently don't compare; run stillpoint check --rehash, in a commit of its own`,
        ]);
        expect(readFileSync(ws.lock, "utf8")).toBe(old);
      }
    }
  });

  it("keeps an entry no module exports, so its version can't start over", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    await check(
      { "rules.ts": { a: contract("order_total", 4, src), b: contract("refund", 1, src) } },
      ws.lock,
      true,
    );
    const result = await check({ "rules.ts": { b: contract("refund", 1, src) } }, ws.lock, true);
    expect(result.problems).toEqual([]);
    expect(result.lines[0]).toBe(
      `note: contract "order_total" wasn't among the modules checked, so its entry in ${ws.lock} is kept as it is, with its version`,
    );
    expect(JSON.parse(readFileSync(ws.lock, "utf8")).contracts.order_total.version).toBe(4);
    const restarted = { "rules.ts": { a: contract("order_total", 1, src) } };
    expect((await check(restarted, ws.lock, true)).problems).toEqual([
      'contract "order_total": its version went down from 4 to 1; versions only rise',
    ]);
  });

  it("reports what it can't fingerprint, import or read, one problem each", async () => {
    const ws = workspace();
    const aliased = ws.source("aliased.ts", 'import { limit } from "@/limits.ts";\n');
    const src = ws.source("rules.ts", RULES);
    const { problems } = await check(
      {
        "aliased.ts": { order: contract("order_total", 1, aliased) },
        "bad.ts": { bot: { ...fulfiller("order_bot", 0, src) } },
        "rules.ts": { refund: contract("refund", 1, src) },
      },
      ws.lock,
      true,
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toBe(
      "bad.ts#bot: a fulfiller's version is invalid: Too small: expected number to be >0",
    );
    expect(problems[1]).toMatch(
      /^contract "order_total" \(aliased\.ts#order\): aliased\.ts: "@\/limits\.ts" doesn't resolve to an installed package/,
    );
    // What could be recorded was.
    expect(Object.keys(JSON.parse(readFileSync(ws.lock, "utf8")).contracts)).toEqual(["refund"]);

    const handlers = createHandlers({
      openReview: noLedger,
      output: { out() {}, err() {} },
      importModule: () => Promise.reject(new Error("Cannot find module")),
    });
    await expect(
      handlers.check({ modules: ["missing.ts"], lock: ws.lock, write: false, rehash: false }),
    ).rejects.toThrow("missing.ts: couldn't import it: Cannot find module");
    expect((await check({ "empty.ts": { limit: 100 } }, ws.lock)).problems).toEqual([
      "empty.ts export no contracts or fulfillers",
    ]);
    writeFileSync(ws.lock, '{"parser":{}}');
    expect((await check({ "rules.ts": {} }, ws.lock)).problems[0]).toMatch(
      /isn't a stillpoint lockfile:$/,
    );
  });

  it("stops a fulfiller's fingerprint at a contract's module, which carries its own version", async () => {
    const ws = workspace();
    const contractSrc = ws.source("contract.ts", RULES);
    const botSrc = ws.source(
      "bot.ts",
      'import { limit } from "./contract.ts";\nexport const bot = () => limit;\n',
    );
    const modules = (version: number) => ({
      "contract.ts": { order: contract("order_total", version, contractSrc) },
      "bot.ts": { bot: fulfiller("order_bot", 1, botSrc) },
    });
    await check(modules(1), ws.lock, true);
    const before = JSON.parse(readFileSync(ws.lock, "utf8"));

    ws.source("contract.ts", RULES.replace("100", "200"));
    const unbumped = await check(modules(1), ws.lock);
    expect(unbumped.problems).toEqual([
      'contract "order_total": its code changed but its version is still 1; raise its version',
    ]);
    expect(unbumped.lines).toContain(
      'fulfiller "order_bot": its source changed in formatting, comments or a contract it imports only, which needs no new version; stillpoint check --write records it, as a parser upgrade will need',
    );
    expect((await check(modules(2), ws.lock, true)).problems).toEqual([]);
    const after = JSON.parse(readFileSync(ws.lock, "utf8"));
    // Its source hash moves, since that covers every file reached, so a rehash stays provable.
    expect(after.fulfillers.order_bot.fingerprint).toBe(before.fulfillers.order_bot.fingerprint);
    expect(after.fulfillers.order_bot.version).toBe(1);
    expect(after.contracts.order_total.version).toBe(2);
  });

  it("refuses a contract and a fulfiller defined in one module, with or without --write", async () => {
    const ws = workspace();
    const src = ws.source("step.ts", RULES);
    const modules = {
      "step.ts": { order: contract("order_total", 1, src), bot: fulfiller("order_bot", 1, src) },
    };
    const why = `fulfiller "order_bot" (step.ts#bot) is defined in the module of contract "order_total" (step.ts#order): a change to either would raise both versions, so keep them in separate files`;
    expect((await check(modules, ws.lock, true)).problems).toEqual([why]);
    expect((await check(modules, ws.lock)).problems).toEqual([why]);
    // Neither was recorded, so moving them apart needs no new version.
    const lock = JSON.parse(readFileSync(ws.lock, "utf8"));
    expect([lock.contracts, lock.fulfillers]).toEqual([{}, {}]);

    // The same module by another URL, or through a link, is still one module.
    const linked = join(ws.root, "linked.ts");
    symlinkSync(join(ws.root, "step.ts"), linked);
    const viaLink = await check(
      {
        "step.ts": { order: contract("order_total", 1, `${src}?v=1`) },
        "linked.ts": { bot: fulfiller("order_bot", 1, pathToFileURL(linked).href) },
      },
      ws.lock,
    );
    expect(viaLink.problems).toEqual([
      expect.stringMatching(
        /^fulfiller "order_bot" \(linked\.ts#bot\) is defined in the module of contract "order_total"/,
      ),
    ]);

    // Apart, each is fingerprinted on its own.
    const apart = {
      "step.ts": { order: contract("order_total", 1, src) },
      "bot.ts": { bot: fulfiller("order_bot", 1, ws.source("bot.ts", BOT)) },
    };
    expect((await check(apart, ws.lock, true)).problems).toEqual([]);
    expect((await check(apart, ws.lock)).problems).toEqual([]);
  });

  it("imports the modules it's given by path", async () => {
    const ws = workspace();
    ws.source(
      "filler.mjs",
      `export const bot = { name: "order_bot", version: 1, source: import.meta.url, [Symbol.for("stillpoint.fulfiller")]: true };\n`,
    );
    const lines: string[] = [];
    const handlers = createHandlers({
      openReview: noLedger,
      output: { out: (line) => lines.push(line), err: (line) => lines.push(line) },
    });
    await handlers.check({
      modules: [join(ws.root, "filler.mjs")],
      lock: ws.lock,
      write: true,
      rehash: false,
    });
    expect(lines.at(-1)).toBe(`0 contracts and 1 fulfiller match ${ws.lock}.`);
  });
});

describe("stillpoint check --rehash", () => {
  /** Rewrites the lockfile as an older parser would have left it: same sources, other trees. */
  function age(lockPath: string): string {
    const lock = JSON.parse(readFileSync(lockPath, "utf8"));
    for (const section of [lock.contracts, lock.fulfillers]) {
      for (const entry of Object.values(section) as { fingerprint: string }[]) {
        entry.fingerprint = "a".repeat(64);
      }
    }
    lock.parser.version = "8.0.0";
    const text = `${JSON.stringify(lock, null, 2)}\n`;
    writeFileSync(lockPath, text);
    return text;
  }

  it("is what a parser mismatch asks for, and rewrites every fingerprint when no source moved", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const bot = ws.source("bot.ts", BOT);
    const modules = {
      "rules.ts": { order: contract("order_total", 2, src), bot: fulfiller("order_bot", 1, bot) },
    };
    await check(modules, ws.lock, true);
    const fresh = readFileSync(ws.lock, "utf8");
    age(ws.lock);

    expect((await check(modules, ws.lock)).problems[0]).toMatch(
      /run stillpoint check --rehash, in a commit of its own$/,
    );
    const rehashed = await check(modules, ws.lock, false, true);
    expect(rehashed.problems).toEqual([]);
    expect(rehashed.lines.slice(0, 2)).toEqual([
      `rehashed 2 entries with @babel/parser ${installedParser().version}, scheme ${FINGERPRINT_SCHEME}, replacing @babel/parser 8.0.0, scheme ${FINGERPRINT_SCHEME}`,
      `wrote ${ws.lock}`,
    ]);
    expect(readFileSync(ws.lock, "utf8")).toBe(fresh);
    expect((await check(modules, ws.lock)).problems).toEqual([]);
  });

  it("refuses when any source changed since the lockfile, naming each, and writes nothing", async () => {
    const ws = workspace();
    const rules = ws.source("rules.ts", RULES);
    const other = ws.source("other.ts", RULES);
    const modules = {
      "rules.ts": {
        order: contract("order_total", 1, rules),
        bot: fulfiller("order_bot", 1, ws.source("bot.ts", BOT)),
      },
      "other.ts": { refund: contract("refund", 1, other) },
    };
    await check(modules, ws.lock, true);
    const aged = age(ws.lock);

    // Even a comment counts: with the old parser gone, nothing can show it changed no code.
    ws.source("rules.ts", `// A note.\n${RULES}`);
    ws.source("bot.ts", `// A note.\n${BOT}`);
    const { problems } = await check(modules, ws.lock, false, true);
    expect(problems).toEqual([
      `refusing to rehash: the source of contract "order_total", fulfiller "order_bot" changed since ${ws.lock} was written; with the old parser installed, commit that change with stillpoint check --write first, then upgrade in a commit of its own, with no rule changes`,
    ]);
    expect(readFileSync(ws.lock, "utf8")).toBe(aged);
  });

  it("refuses a new entry and a missing lockfile, and keeps an entry no module exports", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const order = contract("order_total", 1, src);
    await check({ "rules.ts": { order, refund: contract("refund", 1, src) } }, ws.lock, true);
    const aged = age(ws.lock);

    const added = await check(
      { "rules.ts": { order, bot: fulfiller("order_bot", 1, ws.source("bot.ts", BOT)) } },
      ws.lock,
      false,
      true,
    );
    expect(added.problems).toEqual([
      `fulfiller "order_bot" isn't in ${ws.lock}; record it with stillpoint check --write in its own commit, not with the upgrade`,
    ]);
    expect(readFileSync(ws.lock, "utf8")).toBe(aged);

    const kept = await check({ "rules.ts": { order } }, ws.lock, false, true);
    expect(kept.problems).toEqual([]);
    expect(kept.lines).toContain(
      `note: contract "refund" wasn't among the modules checked, so its entry in ${ws.lock} keeps its old fingerprint`,
    );
    expect(JSON.parse(readFileSync(ws.lock, "utf8")).contracts.refund.fingerprint).toBe(
      "a".repeat(64),
    );

    const none = await check({ "rules.ts": { order } }, join(ws.root, "none.json"), false, true);
    expect(none.problems).toEqual([
      `${join(ws.root, "none.json")} doesn't exist, so there's nothing to rehash`,
    ]);
  });

  it("rewrites an earlier version's fingerprint too, and refuses when its source moved", async () => {
    const ws = workspace();
    const v1 = ws.source("v1.ts", RULES);
    await check({ "v1.ts": { order: contract("order_total", 1, v1) } }, ws.lock, true);
    const both = {
      "v1.ts": { order: contract("order_total", 1, v1) },
      "v2.ts": { order: contract("order_total", 2, ws.source("v2.ts", RULES.replace("1", "2"))) },
    };
    await check(both, ws.lock, true);
    const fresh = readFileSync(ws.lock, "utf8");
    const lock = JSON.parse(fresh);
    lock.contracts.order_total.fingerprint = "a".repeat(64);
    lock.contracts.order_total.earlier[0].fingerprint = "b".repeat(64);
    lock.parser.version = "8.0.0";
    const aged = `${JSON.stringify(lock, null, 2)}\n`;
    writeFileSync(ws.lock, aged);

    expect((await check(both, ws.lock, false, true)).problems).toEqual([]);
    expect(readFileSync(ws.lock, "utf8")).toBe(fresh);

    writeFileSync(ws.lock, aged);
    ws.source("v1.ts", `// A note.\n${RULES}`);
    expect((await check(both, ws.lock, false, true)).problems).toEqual([
      `refusing to rehash: the source of contract "order_total" at version 1 changed since ${ws.lock} was written; with the old parser installed, commit that change with stillpoint check --write first, then upgrade in a commit of its own, with no rule changes`,
    ]);
  });

  it("won't rehash and write in one run", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const modules = { "rules.ts": { order: contract("order_total", 1, src) } };
    expect((await check(modules, ws.lock, true, true)).problems).toEqual([
      "--write and --rehash go in separate commits; give one",
    ]);
  });
});

describe("stillpoint check --since", () => {
  /** The lockfile as a revision under another parser held it: same sources and versions. */
  function olderMethod(text: string): AtRevision {
    const lock = JSON.parse(text);
    lock.parser.scheme += 1000;
    for (const section of [lock.contracts, lock.fulfillers]) {
      for (const entry of Object.values(section) as { fingerprint: string }[]) {
        entry.fingerprint = "a".repeat(64);
      }
    }
    return { kind: "found", text: `${JSON.stringify(lock, null, 2)}\n` };
  }

  it("passes an upgrade that moves no source, and refuses one that comes with code", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const botSrc = ws.source("bot.ts", RULES);
    const modules = (version: number) => ({
      "rules.ts": { order: contract("order_total", version, src) },
      "bot.ts": { bot: fulfiller("order_bot", 1, botSrc) },
    });
    await check(modules(1), ws.lock, true);
    const base = olderMethod(readFileSync(ws.lock, "utf8"));
    const since = { revision: "HEAD", base };

    expect((await check(modules(1), ws.lock, false, false, since)).problems).toEqual([]);

    // A comment counts as well: the rule is about files, not code.
    ws.source("rules.ts", `// A note.\n${RULES}`);
    expect((await check(modules(1), ws.lock, false, false, since)).problems).toEqual([
      expect.stringMatching(/but contract "order_total" changed or is new;/),
    ]);

    ws.source("rules.ts", RULES.replace("100", "200"));
    const changed = await check(modules(2), ws.lock, true, false, since);
    const scheme = FINGERPRINT_SCHEME;
    const parser = `${installedParser().name} ${installedParser().version}`;
    expect(changed.problems).toEqual([
      `${ws.lock} moved from ${parser}, scheme ${scheme + 1000} to ${parser}, scheme ${scheme} since HEAD, so this change can't also change fingerprinted code, but contract "order_total" changed or is new; commit the upgrade on its own`,
    ]);
  });

  it("refuses a new entry with an upgrade, and lets either alone through", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const order = contract("order_total", 1, src);
    await check({ "rules.ts": { order } }, ws.lock, true);
    const text = readFileSync(ws.lock, "utf8");
    const modules = {
      "rules.ts": { order, bot: fulfiller("order_bot", 1, ws.source("bot.ts", BOT)) },
    };
    await check(modules, ws.lock, true);

    const upgraded = await check(modules, ws.lock, false, false, {
      revision: "HEAD",
      base: olderMethod(text),
    });
    expect(upgraded.problems[0]).toMatch(/but fulfiller "order_bot" changed or is new;/);

    const sameMethod = { revision: "HEAD", base: { kind: "found", text } as const };
    expect((await check(modules, ws.lock, false, false, sameMethod)).problems).toEqual([]);
  });

  it("notes a revision that doesn't exist, and passes a lockfile that's new", async () => {
    const ws = workspace();
    const src = ws.source("rules.ts", RULES);
    const modules = { "rules.ts": { order: contract("order_total", 1, src) } };
    const first = await check(modules, ws.lock, true, false, {
      revision: "HEAD",
      base: { kind: "no-revision" },
    });
    expect(first.problems).toEqual([]);
    expect(first.lines).toContain("there's no revision HEAD, so no upgrade guard ran");

    const fresh = await check(modules, ws.lock, false, false, {
      revision: "HEAD",
      base: { kind: "absent" },
    });
    expect(fresh).toEqual({
      lines: [`1 contract and 0 fulfillers match ${ws.lock}.`],
      problems: [],
    });
  });

  it("reads a file at a revision with git", () => {
    const ws = workspace();
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
        { cwd: ws.root, stdio: "ignore" },
      );
    const read = gitIn(ws.root);
    git("init", "-q");
    expect(read("HEAD", "lock.json")).toEqual({ kind: "no-revision" });
    ws.source("other.txt", "x\n");
    git("add", "other.txt");
    git("commit", "-q", "-m", "first");
    expect(read("HEAD", "lock.json")).toEqual({ kind: "absent" });
    ws.source("lock.json", "{}\n");
    git("add", "lock.json");
    git("commit", "-q", "-m", "second");
    ws.source("lock.json", "changed\n");
    expect(read("HEAD", "lock.json")).toEqual({ kind: "found", text: "{}\n" });
    expect(read("HEAD^", "lock.json")).toEqual({ kind: "absent" });
  });
});
