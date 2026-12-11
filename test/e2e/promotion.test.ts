import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { offerResultSchema, type SubmitResult, submitResultSchema } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contractModule, examples, goldenNamed, startOverTools, toolOf } from "./goldens.ts";
import { runCli, type StdioServer, serveOverStdio } from "./processes.ts";

// Promotion end to end, as a person and an agent would meet it: runs filled through a real
// server on a SQLite ledger, reviewed with the CLI at assist, the population promoted on the
// case's hash, and then the same client's runs filled again, now at auto.

const REVIEWER = "reviewer-one";
const LABEL = "e2e-promotion";

const split = examples.find((e) => e.name === "expense-split");
if (split === undefined) throw new Error("no expense-split example");
const MODULE = contractModule(split);

let dir: string;
let db: string;
let population: string;

interface Filled {
  readonly runId: string;
  readonly offerSeq: number;
  readonly submitted: SubmitResult;
}

/** Fills one golden offer through the server's tools and submits it as the golden says. */
async function fill(server: StdioServer, id: string): Promise<Filled> {
  const golden = goldenNamed(split as NonNullable<typeof split>, id);
  const on = split as NonNullable<typeof split>;
  const started = await startOverTools(server, on, { id, golden });
  const { offerSeq } = offerResultSchema.parse(
    await server.expectOk(toolOf(on, "offer"), started.offer),
  );
  const submitted = submitResultSchema.parse(
    await server.expectOk(toolOf(on, "submit"), {
      runId: started.runId,
      ...(golden.submit === "as_is" ? { mode: "as_is" } : {}),
    }),
  );
  return { runId: started.runId, offerSeq, submitted };
}

async function serving<T>(work: (server: StdioServer) => Promise<T>): Promise<T> {
  const server = await serveOverStdio({ modules: [MODULE], db, label: LABEL });
  try {
    return await work(server);
  } finally {
    // The server lets go of the ledger before the person opens it.
    await server.close();
  }
}

/** A command that must succeed; its output lines. */
async function cli(...args: string[]): Promise<string[]> {
  const result = await runCli([...args, "--db", db]);
  expect(result, result.stderr).toMatchObject({ code: 0, stderr: "" });
  return result.stdout.trimEnd().split("\n");
}

/** The hash `promote show` prints for the population now. */
async function caseHashNow(): Promise<string> {
  const printed = JSON.parse(
    (await cli("promote", "show", population, "--contracts", MODULE, "--json")).join("\n"),
  ) as { hash: string };
  return printed.hash;
}

async function decide(action: "promote" | "keep" | "demote", hash: string): Promise<string[]> {
  return cli(
    action,
    population,
    "--by",
    REVIEWER,
    "--reason",
    "Synthetic: the end-to-end test's decision.",
    "--case",
    hash,
    "--contracts",
    MODULE,
  );
}

const kinds = (filled: Filled) => filled.submitted.reasons.map((reason) => reason.kind);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "stillpoint-e2e-"));
  db = join(dir, "ledger.db");
  const atAssist = await serving(async (server) => [
    await fill(server, "settled-even-split"),
    await fill(server, "settled-uneven-split"),
  ]);
  for (const filled of atAssist) {
    expect(filled.submitted.result).toBe("review");
    expect(kinds(filled)).toEqual(["assist"]);
    // Each run makes one offer, number 1 within its run as the CLI counts.
    await cli("approve", filled.runId, "--offer", "1", "--by", REVIEWER);
  }
  const ledger = SqliteLedger.open(db);
  try {
    const [first] = await ledger.runs();
    population = first?.population ?? "";
  } finally {
    ledger.close();
  }
}, 60_000);

afterAll(async () => {
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

describe("promotion through the server and the CLI", () => {
  const atAuto: Record<string, Filled> = {};
  const later: Filled[] = [];

  it("shows the case read now and promotes on its hash, and only on that hash", async () => {
    const shown = await cli("promote", "show", population, "--contracts", MODULE);
    expect(shown[0]).toBe(`Promotion case for ${population}`);
    expect(shown).toContain(
      `Agreement, people (${REVIEWER}): 2 of 2 clean runs approved unchanged; at least 22.4% at 95% confidence`,
    );
    const hash = shown.at(-1)?.replace(/^Case /, "") ?? "";
    expect(hash).toBe(await caseHashNow());

    const stale = await runCli([
      "promote",
      population,
      "--by",
      REVIEWER,
      "--reason",
      "Synthetic.",
      "--case",
      "0".repeat(64),
      "--contracts",
      MODULE,
      "--db",
      db,
    ]);
    expect(stale.code).not.toBe(0);
    expect(stale.stderr).toContain("The case changed since you read it");

    expect(await decide("promote", hash)).toEqual([
      `Promoted ${population} from assist to auto, by ${REVIEWER}, on case ${hash.slice(0, 12)}.`,
    ]);
  });

  it("settles clean runs at auto, while flagged and as_is runs still wait", async () => {
    await serving(async (server) => {
      atAuto.clean = await fill(server, "settled-even-split");
      atAuto.flagged = await fill(server, "review-too-many-transfers");
      atAuto.asIs = await fill(server, "review-clean-as-is");
      // Clean runs 2 to 19 at auto settle; the 20th is the default spot check.
      for (let i = 2; i <= 20; i++) later.push(await fill(server, "settled-uneven-split"));
    });
    expect(atAuto.clean?.submitted.result).toBe("settled");
    expect(atAuto.flagged?.submitted.result).toBe("review");
    expect(kinds(atAuto.flagged as Filled)).toEqual(["flag"]);
    expect(atAuto.asIs?.submitted.result).toBe("review");
    expect(kinds(atAuto.asIs as Filled)).toEqual(["as_is"]);
    expect(later.slice(0, -1).map((filled) => filled.submitted.result)).toEqual(
      Array(18).fill("settled"),
    );
  }, 60_000);

  it("sends one clean run in 20 at auto to a person as a spot check", async () => {
    const spot = later.at(-1) as Filled;
    expect(spot.submitted.result).toBe("review");
    expect(kinds(spot)).toEqual(["spot_check"]);
    const waiting = await cli("review", "list");
    expect(waiting.find((line) => line.includes(spot.runId))).toMatch(/spot check, 1 in 20$/);
  });

  it("holds settlement final at auto: a run settled with no person can't be approved or rejected", async () => {
    const { runId } = atAuto.clean as Filled;
    const late = [
      ["approve", runId, "--offer", "1", "--by", REVIEWER],
      ["reject", runId, "--reason", "Synthetic: too late.", "--by", REVIEWER],
    ];
    for (const args of late) {
      const result = await runCli([...args, "--db", db]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toBe(`Run "${runId}" is settled, not waiting for review\n`);
    }
  });

  it("demotes on a fresh case, after which a clean run waits for a person again", async () => {
    expect((await decide("demote", await caseHashNow()))[0]).toMatch(/^Demoted .* to assist/);
    const after = await serving((server) => fill(server, "settled-even-split"));
    expect(after.submitted.result).toBe("review");
    expect(kinds(after)).toEqual(["assist"]);

    const ledger = SqliteLedger.open(db);
    try {
      expect((await ledger.decisions()).map((d) => [d.action, d.from, d.to, d.by.name])).toEqual([
        ["promote", "assist", "auto", REVIEWER],
        ["demote", "auto", "assist", REVIEWER],
      ]);
    } finally {
      ledger.close();
    }
  }, 60_000);
});
