import { readdirSync, readFileSync } from "node:fs";
import {
  BUILTIN_CHECK_IDS,
  createCheckContext,
  type Fixture,
  findingPaths,
  fixtureSchema,
  type GoldenOffer,
  goldenOfferSchema,
  type RunContext,
  runFromFixture,
  type Values,
} from "stillpoint";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { contract, isBefore, latestFor, MAX_ITEMS } from "./contract.ts";
import { getAttendees, getTranscript, MEETINGS } from "./meetings.ts";

type MeetingValues = Values<typeof contract.fields>;
type Item = MeetingValues["items"][number];
type Input = z.output<typeof contract.input>;

function readAll<T>(folder: string, schema: z.ZodType<T>): Map<string, T> {
  const dir = new URL(`./${folder}/`, import.meta.url);
  return new Map(
    readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => [
        name.slice(0, -".json".length),
        schema.parse(JSON.parse(readFileSync(new URL(name, dir), "utf8"))),
      ]),
  );
}

const fixtures: Map<string, Fixture> = readAll("fixtures", fixtureSchema);
const goldens: Map<string, GoldenOffer> = readAll("golden", goldenOfferSchema);

async function runOf(fixtureId: string): Promise<RunContext<Input>> {
  const fixture = fixtures.get(fixtureId);
  if (fixture === undefined) throw new Error(`No fixture "${fixtureId}".`);
  return (await runFromFixture(contract, fixture)) as RunContext<Input>;
}

/** The offer's values parsed field by field, or undefined if any is missing or malformed. */
function parsedValues(values: Readonly<Record<string, unknown>>): MeetingValues | undefined {
  const parsed: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(contract.fields)) {
    if (values[name] === undefined) return undefined;
    const result = field.schema.safeParse(values[name]);
    if (!result.success) return undefined;
    parsed[name] = result.data;
  }
  return Object.keys(values).every((name) => Object.hasOwn(contract.fields, name))
    ? (parsed as MeetingValues)
    : undefined;
}

/** Runs the contract checks in order, stopping after a gate that reports anything. */
function contractFindings(values: MeetingValues, run: RunContext<Input>) {
  const context = createCheckContext(contract, run);
  const findings: { checkId: string; path: string[]; severity: string }[] = [];
  for (const check of contract.checks) {
    const found = check.run(values, context);
    for (const finding of found) {
      findings.push({
        checkId: check.id,
        path: [...findingPaths(finding.path)],
        severity: check.severity,
      });
    }
    if (check.gate === true && found.length > 0) break;
  }
  return findings;
}

async function findingsFor(goldenId: string, change?: (items: Item[]) => Item[]) {
  const golden = goldens.get(goldenId);
  if (golden === undefined) throw new Error(`No golden offer "${goldenId}".`);
  const values = parsedValues(golden.offer.values);
  if (values === undefined) throw new Error(`"${goldenId}" doesn't reach the contract checks.`);
  const changed = change === undefined ? values : { items: change([...values.items]) };
  return contractFindings(changed, await runOf(golden.fixture));
}

const firedIds = async (goldenId: string, change: (items: Item[]) => Item[]) =>
  (await findingsFor(goldenId, change)).map((finding) => finding.checkId);

describe("meeting helpers", () => {
  it("counts only an earlier day as before, so the same day isn't", () => {
    expect(isBefore("2026-03-01", "2026-03-02")).toBe(true);
    expect(isBefore("2026-03-02", "2026-03-02")).toBe(false);
    expect(isBefore("2026-03-03", "2026-03-02")).toBe(false);
    expect(isBefore("2026-12-31", "2027-01-01")).toBe(true);
  });

  it("takes the newest call for the run's meeting and ignores other meetings", () => {
    const calls = [
      { args: { meetingId: "mtg-001" }, n: 1 },
      { args: { meetingId: "mtg-002" }, n: 2 },
      { args: { meetingId: "mtg-001" }, n: 3 },
    ];
    expect(latestFor(calls, "mtg-001")?.n).toBe(3);
    expect(latestFor(calls, "mtg-002")?.n).toBe(2);
    expect(latestFor(calls, "mtg-009")).toBeUndefined();
  });
});

describe("meeting lookups", () => {
  it("serve every meeting's records in their declared shapes", async () => {
    for (const meetingId of MEETINGS.keys()) {
      for (const served of [getTranscript, getAttendees]) {
        const result: unknown = await served.run({ meetingId });
        expect(() => served.output.parse(result)).not.toThrow();
      }
    }
  });

  it("refuse a meeting that doesn't exist", () => {
    expect(() => getTranscript.run({ meetingId: "mtg-999" })).toThrow(/No meeting "mtg-999"/);
  });
});

describe("meeting fixtures", () => {
  it.each([...fixtures.keys()])("%s replays over the synthetic meetings", async (id) => {
    await expect(runOf(id)).resolves.toBeDefined();
  });
});

describe("meeting golden offers", () => {
  const all = [...goldens.entries()];

  it("number at least ten and reach every route", () => {
    expect(all.length).toBeGreaterThanOrEqual(10);
    expect(new Set(all.map(([, g]) => g.expected.route))).toEqual(
      new Set(["settled", "blocked", "review"]),
    );
  });

  it("fire every contract check and every built-in check at least once", () => {
    const fired = new Set(all.flatMap(([, g]) => g.expected.findings.map((f) => f.checkId)));
    for (const id of [...contract.checks.map((c) => c.id), ...BUILTIN_CHECK_IDS]) {
      expect(fired, id).toContain(id);
    }
  });

  it.each(all)("%s names a fixture that exists", (_id, golden) => {
    expect(fixtures.has(golden.fixture)).toBe(true);
  });

  it.each(all)("%s has the outcome and route its findings give", (_id, golden) => {
    const { findings, missing } = golden.expected;
    const blocked = findings.some((f) => f.severity === "blocker");
    const flagged = findings.some((f) => f.severity === "flag");
    expect(golden.expected.outcome).toBe(
      blocked ? "invalid" : missing.length > 0 ? "incomplete" : "valid",
    );
    expect(golden.expected.route).toBe(
      blocked || (missing.length > 0 && golden.submit === "complete")
        ? "blocked"
        : flagged || golden.submit === "as_is"
          ? "review"
          : "settled",
    );
  });

  const checked = all.filter(([, g]) => parsedValues(g.offer.values) !== undefined);

  it.each(checked)("%s gets its expected contract findings", async (id, golden) => {
    const expected = golden.expected.findings.filter((f) => !BUILTIN_CHECK_IDS.has(f.checkId));
    expect(await findingsFor(id)).toEqual(expected);
  });
});

// Each check has a golden offer close enough to its line that a small change crosses it.
describe("meeting checks fire on small changes", () => {
  const at = (index: number, change: (item: Item) => Item) => (items: Item[]) =>
    items.map((item, i) => (i === index ? change(item) : item));

  it("owner_attended: an owner's name cut short", async () => {
    expect(
      await firedIds(
        "settled-three-items",
        at(0, (item) => ({ ...item, owner: item.owner.slice(0, -1) })),
      ),
    ).toEqual(["owner_attended"]);
  });

  it("due_not_before_meeting: the item due the day after moved two days sooner", async () => {
    expect(
      await firedIds(
        "settled-three-items",
        at(2, (item) => ({ ...item, due: "2026-03-01" })),
      ),
    ).toEqual(["due_not_before_meeting"]);
    // One day sooner is the meeting's own day, which a meeting can set.
    expect(
      await firedIds(
        "settled-three-items",
        at(2, (item) => ({ ...item, due: "2026-03-02" })),
      ),
    ).toEqual([]);
  });

  it("item_has_due_date: a due date dropped", async () => {
    expect(
      await firedIds(
        "settled-three-items",
        at(0, ({ due: _, ...item }) => item),
      ),
    ).toEqual(["item_has_due_date"]);
  });

  it(`at_most_ten_items: one item added to a list of ${MAX_ITEMS}`, async () => {
    expect(await firedIds("settled-ten-items", (items) => [...items, items[0] as Item])).toEqual([
      "at_most_ten_items",
    ]);
  });
});
