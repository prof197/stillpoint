import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, derived, extracted, lookup } from "../contract/index.ts";
import { anthropicProvider } from "../judgment/index.ts";
import { MemoryLedger, populationKey } from "../ledger/index.ts";
import { createLoop, type OfferInput } from "../loop/index.ts";
import { type FulfillContext, run, type ScriptStep, scriptedFulfiller } from "../run/index.ts";
import { createHandlers } from "./create.ts";
import { FakeReview } from "./fake-review.ts";
import { CommandFailure } from "./handlers.ts";
import { type ReplayHandlerOptions, replayHandlers } from "./replay.ts";

const catalog = new Map([
  ["item-001", { label: "Item item-001", cents: 1200 }],
  ["item-002", { label: "Item item-002", cents: 900 }],
  ["item-003", { label: "Item item-003", cents: 500 }],
]);

const findItem = lookup({
  name: "find_item",
  description: "One catalog item by id.",
  input: z.object({ id: z.string() }),
  output: z.object({ label: z.string(), cents: z.number().int() }),
  run: ({ id }) => {
    const item = catalog.get(id);
    if (item === undefined) throw new Error(`No item "${id}"`);
    return item;
  },
});

const fields = {
  label: extracted(z.string()),
  cents: extracted(z.number().int()),
  note: derived(z.string()),
};

const itemNote = defineContract({
  name: "item_note",
  version: 1,
  source: import.meta.url,
  description: "A short note on one catalog item.",
  input: z.object({ itemId: z.string() }),
  lookups: [findItem],
  fields,
  checks: [],
});

/**
 * Version 2 adds a tone no case labeled, so each replay has a field for a person, and reads
 * only the first two items' ids, so item-003's case is not replayable.
 */
const itemNoteV2 = defineContract({
  name: "item_note",
  version: 2,
  source: import.meta.url,
  description: "A short note on one catalog item, with its tone.",
  input: z.object({ itemId: z.string().regex(/-00[12]$/) }),
  lookups: [findItem],
  fields: { ...fields, tone: derived(z.enum(["plain", "warm"])) },
  checks: [],
});

type ItemInput = { readonly itemId: string };

function noteStep(wording: string, tone?: string): ScriptStep<ItemInput> {
  return async ({ input, lookup: call }: FulfillContext<ItemInput>): Promise<OfferInput> => {
    const { sourceId, result } = await call("find_item", { id: input.itemId });
    const item = result as { label: string; cents: number };
    return {
      values: {
        label: item.label,
        cents: item.cents,
        note: `${item.label} ${wording}`,
        ...(tone === undefined ? {} : { tone }),
      },
      citations: {
        label: [{ source: sourceId, at: "label" }],
        cents: [{ source: sourceId, at: "cents" }],
        note: [{ source: sourceId }],
        ...(tone === undefined ? {} : { tone: [{ source: sourceId }] }),
      },
    };
  };
}

const agent = scriptedFulfiller<ItemInput>({
  name: "toy_agent",
  steps: [noteStep("is in stock.")],
});
const plain = scriptedFulfiller<ItemInput>({
  name: "plain_note",
  steps: [noteStep("is on the shelf.", "plain")],
});
const population = populationKey({
  contract: { name: "item_note", version: 2 },
  fulfiller: { ...plain.identity },
});

/** Each catalog item filled live under version 1 by the agent and approved by a person. */
async function captured(): Promise<MemoryLedger> {
  const ledger = new MemoryLedger();
  let day = 0;
  const api = createLoop({
    ledger,
    contracts: [itemNote],
    now: () => `2026-03-0${day}T09:00:00Z`,
    newRunId: () => `run-00${day}`,
  });
  for (const itemId of catalog.keys()) {
    day += 1;
    const filled = await run(itemNote, { itemId }, agent, { api });
    const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
    await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
  }
  return ledger;
}

const NOW = "2026-03-10T09:00:00.000Z";

function setup(
  ledger: MemoryLedger,
  modules: Record<string, Record<string, unknown>> = {},
  options: Partial<ReplayHandlerOptions> = {},
) {
  const lines: string[] = [];
  const handlerOptions = {
    openLedger: async () => ledger,
    now: () => NOW,
    output: { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) },
    importModule: async (path: string) => {
      const found = {
        "contracts.ts": { itemNote, itemNoteV2 },
        "fulfiller.ts": { agent, plain },
        ...modules,
      }[path];
      if (found === undefined) throw new Error(`no module ${path}`);
      return found;
    },
  };
  const handlers = {
    ...createHandlers({ ...handlerOptions, openReview: () => new FakeReview() }),
    ...replayHandlers({ ...handlerOptions, ...options }),
  };
  return { lines, handlers };
}

const args = {
  db: "runs.db",
  population,
  fulfiller: "fulfiller.ts",
  contracts: ["contracts.ts"],
  dryRun: false,
  live: false,
};

async function failure(promise: Promise<unknown>): Promise<readonly string[]> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof CommandFailure)) throw new Error(`expected a CommandFailure: ${error}`);
  return error.problems;
}

describe("stillpoint replay", () => {
  it("replays the population's cases through its fulfiller and records them, printing the counts", async () => {
    const ledger = await captured();
    const { lines, handlers } = setup(ledger);
    await handlers.replay(args);

    expect(lines).toEqual([
      `Replayed 2 of 3 cases under item_note version 2 (cases from version 1), as ${population} replay.`,
      "Not replayable, so not counted: 1",
      expect.stringMatching(
        /^ {2}run-003\.\d+ \(version 1\) {2}Its input doesn't parse under version 2/,
      ),
      "Fields: 4 matched, 2 differed, 2 new.",
      "2 replays have new fields for a person to judge: stillpoint replay waiting",
    ]);
    const [record] = await ledger.replayRecords({ population: `${population} replay` });
    expect(record).toMatchObject({
      at: NOW,
      by: { kind: "automated", name: "replay" },
      contract: { name: "item_note", version: 2 },
      fulfiller: plain.identity,
      runs: [{ of: { runId: "run-001" } }, { of: { runId: "run-002" } }],
      notReplayable: [{ runId: "run-003", version: 1 }],
    });
    // The live population has no run of its own: replays are kept apart.
    expect(await ledger.runs({ population })).toEqual([]);
  });

  it("works a pass out with --dry-run, recording nothing", async () => {
    const ledger = await captured();
    const before = (await ledger.runs()).length;
    const { lines, handlers } = setup(ledger);
    await handlers.replay({ ...args, dryRun: true, by: "Reviewer One" });

    expect(lines[0]).toBe("Dry run: nothing is recorded and no model is asked.");
    expect(lines).toContain("Fields: 4 matched, 2 differed, 2 new.");
    expect(lines.at(-1)).toBe("Judgment: every request has recorded answers; no call needed.");
    expect((await ledger.runs()).length).toBe(before);
    expect(await ledger.replayRecords()).toEqual([]);
  });

  it("records the person who ran it, when one is named", async () => {
    const ledger = await captured();
    const { handlers } = setup(ledger);
    await handlers.replay({ ...args, by: "Reviewer One" });
    expect((await ledger.replayRecords())[0]?.by).toEqual({ kind: "person", name: "Reviewer One" });
  });

  it("works the population out from the modules when no key is given, and prints it", async () => {
    const ledger = await captured();
    const { lines, handlers } = setup(ledger, { "plain.ts": { plain } });
    const { population: _, ...unkeyed } = args;
    await handlers.replay({ ...unkeyed, fulfiller: "plain.ts" });
    expect(lines[0]).toBe(`Population: ${population}`);
    expect(lines[1]).toMatch(/^Replayed 2 of 3 cases under item_note version 2/);
    expect((await ledger.replayRecords())[0]?.population).toBe(`${population} replay`);
  });

  it("asks for the key when the modules leave the population in doubt", async () => {
    const ledger = await captured();
    const other = defineContract({ ...itemNote, name: "other_note" });
    const { handlers } = setup(ledger, { "plain.ts": { plain }, "both.ts": { itemNote, other } });
    const { population: _, ...unkeyed } = args;

    const twoFulfillers = await failure(handlers.replay(unkeyed));
    expect(twoFulfillers[0]).toBe(
      "fulfiller.ts exports 2 fulfillers: give the population key to say which replays; with item_note@2, they fill:",
    );
    expect(twoFulfillers.slice(1)).toContain(`  ${population}`);
    expect(
      await failure(handlers.replay({ ...unkeyed, fulfiller: "plain.ts", contracts: ["both.ts"] })),
    ).toEqual([
      "both.ts export item_note, other_note: give the population key, as stats and review list print it, to say which contract replays",
    ]);
    expect(await ledger.replayRecords()).toEqual([]);
  });

  it("accepts the replay population's key for the live one's", async () => {
    const ledger = await captured();
    const { lines, handlers } = setup(ledger);
    await handlers.replay({ ...args, population: `${population} replay` });
    expect(lines[0]).toMatch(/^Replayed 2 of 3 cases/);
  });

  it("refuses flags that disagree, a fulfiller that isn't the population's, or no case", async () => {
    const ledger = await captured();
    const { handlers } = setup(ledger, { "other.ts": { agent } });

    expect(
      await failure(handlers.replay({ ...args, dryRun: true, live: true, maxUsd: 1 })),
    ).toEqual(["--dry-run asks no model and --live does: give one of them"]);
    expect(await failure(handlers.replay({ ...args, live: true }))).toEqual([
      "--live needs --max-usd: the most its model calls may spend, in US dollars",
    ]);
    expect(await failure(handlers.replay({ ...args, maxUsd: 1 }))).toEqual([
      "--max-usd limits --live's model calls, and only they spend",
    ]);
    expect(await failure(handlers.replay({ ...args, live: true, maxUsd: Number.NaN }))).toEqual([
      "--max-usd is a number of US dollars above 0, not NaN",
    ]);

    const problems = await failure(handlers.replay({ ...args, fulfiller: "other.ts" }));
    expect(problems[0]).toBe(
      `other.ts exports no fulfiller of ${population}; with item_note@2, its fulfillers fill:`,
    );
    expect(problems.slice(1)).toEqual([
      `  ${populationKey({ contract: { name: "item_note", version: 2 }, fulfiller: { ...agent.identity } })}`,
    ]);
    expect(
      await failure(handlers.replay({ ...args, population: population.replace("@2", "@3") })),
    ).toEqual([
      expect.stringMatching(/is filled by item_note@3, which contracts\.ts don't export/),
    ]);
    // A label the key doesn't name makes another population.
    expect((await failure(handlers.replay({ ...args, label: "trial" })))[0]).toMatch(
      /^fulfiller\.ts exports no fulfiller of /,
    );

    const empty = setup(new MemoryLedger());
    expect(await failure(empty.handlers.replay(args))).toEqual([
      "No case of item_note at version 2 or earlier settled with accepted values, so there's nothing to replay",
    ]);
    expect(await ledger.replayRecords()).toEqual([]);
  });

  it("lists the replays waiting on a person, records their judgment, and promote show prints the row", async () => {
    const ledger = await captured();
    const { lines, handlers } = setup(ledger);
    await handlers.replay(args);
    lines.length = 0;

    await handlers.replayWaiting({ db: "runs.db" });
    expect(lines).toEqual([
      `replay-run-001-5  replays run-001.5 (version 1)  ${population} replay`,
      '  tone  "plain"',
      `replay-run-002-5  replays run-002.5 (version 1)  ${population} replay`,
      '  tone  "plain"',
      "",
      "Judge each new field: stillpoint replay judge <run> --by <name> --right <fields...> --wrong <fields...>",
    ]);
    lines.length = 0;

    await handlers.replayJudge({
      db: "runs.db",
      runId: "replay-run-001-5",
      by: "Reviewer One",
      right: ["tone"],
      wrong: [],
    });
    expect(lines).toEqual(["replay-run-001-5 judged by Reviewer One.", "  right  tone"]);
    expect(
      await failure(
        handlers.replayJudge({
          db: "runs.db",
          runId: "replay-run-002-5",
          by: "Reviewer One",
          right: [],
          wrong: ["note"],
        }),
      ),
    ).toEqual([
      expect.stringMatching(/not new in this replay, so already scored: note; not judged: tone/),
    ]);
    lines.length = 0;
    await handlers.replayWaiting({ db: "runs.db", population: `${population} replay` });
    expect(lines[0]).toMatch(/^replay-run-002-5 /);

    lines.length = 0;
    await handlers.promoteShow({
      db: "runs.db",
      contracts: ["contracts.ts"],
      population,
      json: false,
    });
    expect(lines).toContain(
      `Replayed: 2 of 3 captured cases (${NOW}, by replay), scored by the automated reviewer "replay", never pooled`,
    );
    expect(lines.some((line) => line.includes("not replayable"))).toBe(true);
  });
});

describe("stillpoint replay on a contract with a judgment", () => {
  const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;
  const judged = (version: number, ask: string) =>
    defineContract({
      name: "friendly_note",
      version,
      source: import.meta.url,
      description: "A short note on one catalog item.",
      input: z.object({ itemId: z.string() }),
      lookups: [findItem],
      fields,
      checks: [],
      judgment: {
        model: MODEL,
        questions: {
          friendly: {
            ask,
            criteria: "A friendly note greets the reader.",
            covers: ["note"],
            answer: z.boolean(),
          },
        },
        judge: (answers: { friendly: boolean }) =>
          answers.friendly
            ? []
            : [
                {
                  severity: "flag" as const,
                  questions: ["friendly" as const],
                  path: "note",
                  message: "Reads unfriendly.",
                },
              ],
      },
    });
  // The question is asked anew, so no answer recorded under version 1 covers version 2.
  const friendly = judged(1, "Does the note read friendly?");
  const friendlyV2 = judged(2, "Does the note read friendly to a customer?");
  const writer = scriptedFulfiller<ItemInput>({
    name: "plain_note",
    steps: [noteStep("is on the shelf.")],
  });
  const judgedPopulation = populationKey({
    contract: { name: "friendly_note", version: 2 },
    fulfiller: { ...writer.identity },
  });

  async function judgedLedger(): Promise<MemoryLedger> {
    const ledger = new MemoryLedger();
    let day = 0;
    const api = createLoop({
      ledger,
      contracts: [friendly],
      now: () => `2026-03-0${day}T09:00:00Z`,
      newRunId: () => `run-00${day}`,
      judgment: async () => ({ ok: true, answers: { friendly: true }, cached: false, costUsd: 0 }),
    });
    const filler = scriptedFulfiller<ItemInput>({
      name: "toy_agent",
      steps: [noteStep("is in stock.")],
    });
    for (const itemId of ["item-001", "item-002"]) {
      day += 1;
      const filled = await run(friendly, { itemId }, filler, { api });
      const offerSeq = filled.attempts.at(-1)?.offerResult.offerSeq ?? 0;
      await api.approve(filled.runId, { by: "reviewer-one", offerSeq });
    }
    return ledger;
  }

  /** A fetch standing in for the provider: it answers every call, and counts them. */
  function fakeFetch() {
    let calls = 0;
    const fetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          type: "message",
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify({ friendly: true }) }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1_000, output_tokens: 200 },
        }),
      );
    };
    return { fetch: fetch as unknown as typeof globalThis.fetch, calls: () => calls };
  }

  function judgedSetup(ledger: MemoryLedger, fetch: typeof globalThis.fetch) {
    // A named answers file must exist, so each test starts from an empty one.
    const answers = join(mkdtempSync(join(tmpdir(), "stillpoint-replay-")), "answers.jsonl");
    writeFileSync(answers, "");
    const { lines, handlers } = setup(
      ledger,
      { "contracts.ts": { friendly, friendlyV2 }, "fulfiller.ts": { writer } },
      {
        live: {
          fetch,
          env: { ANTHROPIC_API_KEY: "test-key-not-real" },
          providers: { anthropic: anthropicProvider },
        },
      },
    );
    const judgedArgs = { ...args, population: judgedPopulation, answers };
    return { lines, handlers, judgedArgs, answers };
  }

  it("estimates the model calls a pass needs with --dry-run, asking no model", async () => {
    const ledger = await judgedLedger();
    const fake = fakeFetch();
    const { lines, handlers, judgedArgs } = judgedSetup(ledger, fake.fetch);
    await handlers.replay({ ...judgedArgs, dryRun: true });

    expect(lines).toContain(
      "Judgment unanswered on 2 replays: run-001.6 (version 1), run-002.6 (version 1)",
    );
    expect(lines.at(-1)).toMatch(
      /^Judgment: 2 requests without recorded answers, up to 2 calls, at most \$0\.\d{4} \(\$0\.\d{4} a call at worst\)\.$/,
    );
    expect(fake.calls()).toBe(0);
    expect(await ledger.replayRecords()).toEqual([]);
  });

  it("asks the pinned model with --live within --max-usd, keeping its answers in the cache", async () => {
    const ledger = await judgedLedger();
    const fake = fakeFetch();
    const { lines, handlers, judgedArgs, answers } = judgedSetup(ledger, fake.fetch);
    await handlers.replay({ ...judgedArgs, live: true, maxUsd: 1 });

    expect(lines[0]).toMatch(/^Judgment: 2 requests without recorded answers/);
    expect(lines).not.toContain(expect.stringMatching(/^Judgment unanswered/));
    expect(lines.at(-1)).toMatch(/^Judgment: 2 calls sent, \$0\.\d{4} spent of \$1\.0000\.$/);
    expect(fake.calls()).toBe(2);
    expect(readFileSync(answers, "utf8").trim().split("\n")).toHaveLength(2);

    // The answers are kept, so a second pass asks nothing.
    lines.length = 0;
    await handlers.replay({ ...judgedArgs, dryRun: true });
    expect(lines.at(-1)).toBe("Judgment: every request has recorded answers; no call needed.");
  });

  it("sends no call whose worst case could pass the limit", async () => {
    const ledger = await judgedLedger();
    const fake = fakeFetch();
    const { lines, handlers, judgedArgs } = judgedSetup(ledger, fake.fetch);
    await handlers.replay({ ...judgedArgs, live: true, maxUsd: 0.0001 });

    expect(fake.calls()).toBe(0);
    expect(lines.at(-1)).toBe(
      "Judgment: 0 calls sent, $0.0000 spent of $0.0001; 2 calls not sent, for the limit.",
    );
  });

  it("refuses --live before replaying when the model's key isn't in the environment", async () => {
    const ledger = await judgedLedger();
    const { judgedArgs } = judgedSetup(ledger, fakeFetch().fetch);
    const { handlers: keyless } = setup(
      ledger,
      { "contracts.ts": { friendly, friendlyV2 }, "fulfiller.ts": { writer } },
      { live: { env: {}, providers: { anthropic: anthropicProvider } } },
    );
    expect(await failure(keyless.replay({ ...judgedArgs, live: true, maxUsd: 1 }))).toEqual([
      "Live judgment needs ANTHROPIC_API_KEY in the environment",
    ]);
    expect(await ledger.replayRecords()).toEqual([]);
  });
});
