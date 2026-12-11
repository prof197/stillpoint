import { describe, expect, it } from "vitest";
import { type Handlers, parseAssignments, UNBUILT } from "./handlers.ts";
import { buildProgram } from "./program.ts";

/** Parses one command line, recording which handler got which arguments. */
async function parse(argv: string[]): Promise<{ calls: [string, unknown][]; errors: string }> {
  const calls: [string, unknown][] = [];
  const record = (name: string) => async (args: unknown) => {
    calls.push([name, args]);
  };
  const handlers = Object.fromEntries(
    Object.keys(UNBUILT).map((name) => [name, record(name)]),
  ) as unknown as Handlers;
  let errors = "";
  const output = { writeOut: () => {}, writeErr: (text: string) => (errors += text) };
  const program = buildProgram(handlers);
  // Subcommands copy these settings when they're created, so each is set on its own.
  for (const command of [
    program,
    ...program.commands,
    ...program.commands.flatMap((c) => c.commands),
  ]) {
    command.exitOverride().configureOutput(output);
  }
  try {
    await program.parseAsync(argv, { from: "user" });
  } catch {
    // Commander throws after writing the error; the test reads the error text.
  }
  return { calls, errors };
}

describe("the stillpoint command", () => {
  it("has the review commands, serve, check, stats, evals, the rung, act and replay commands", () => {
    const names = buildProgram(UNBUILT).commands.map((c) => c.name());
    expect(names).toEqual([
      "review",
      "approve",
      "approve-rest",
      "correct",
      "reject",
      "serve",
      "check",
      "stats",
      "evals",
      "promote",
      "keep",
      "demote",
      "act",
      "replay",
    ]);
  });

  it("parses promote show, and promote, keep and demote with the case they decide on", async () => {
    expect(
      (await parse(["promote", "show", "toy@1 label=x", "--contracts", "a.ts", "--json"])).calls,
    ).toEqual([
      [
        "promoteShow",
        { population: "toy@1 label=x", contracts: ["a.ts"], json: true, db: "stillpoint.db" },
      ],
    ]);
    const decided = (action: string) => ({
      db: "x.db",
      contracts: ["a.ts", "b.ts"],
      population: "toy@1",
      action,
      by: "Reviewer One",
      reason: "Clean and covered",
      caseHash: "abc",
    });
    for (const action of ["promote", "keep", "demote"]) {
      const { calls } = await parse([
        action,
        "toy@1",
        "--by",
        "Reviewer One",
        "--reason",
        "Clean and covered",
        "--case",
        "abc",
        "--contracts",
        "a.ts",
        "b.ts",
        "--db",
        "x.db",
      ]);
      expect(calls).toEqual([["decide", decided(action)]]);
    }
    expect((await parse(["promote", "toy@1", "--by", "x", "--reason", "y"])).errors).toMatch(
      /required option/,
    );
  });

  it("lists the options of promote <population> in promote's help", () => {
    const promote = buildProgram(UNBUILT).commands.find((c) => c.name() === "promote");
    let help = "";
    promote?.configureOutput({ writeOut: (text) => (help += text) }).outputHelp();
    expect(help).toContain("show [options] <population>");
    expect(help).toContain("Usage: stillpoint promote [options] <population>");
    for (const option of ["--by <name>", "--reason <text>", "--case <hash>", "--contracts"]) {
      expect(help).toContain(option);
    }
  });

  it("parses replay <population>, replay waiting and replay judge", async () => {
    const population = "toy@2 fulfiller=plain@1#abc";
    expect(
      (await parse(["replay", population, "--fulfiller", "f.ts", "--contracts", "a.ts", "b.ts"]))
        .calls,
    ).toEqual([
      [
        "replay",
        {
          population,
          fulfiller: "f.ts",
          contracts: ["a.ts", "b.ts"],
          dryRun: false,
          live: false,
          db: "stillpoint.db",
        },
      ],
    ]);
    const { calls } = await parse([
      "replay",
      population,
      "--fulfiller",
      "f.ts",
      "--contracts",
      "a.ts",
      "--live",
      "--max-usd",
      "2.5",
      "--answers",
      "answers.jsonl",
      "--label",
      "trial",
      "--by",
      "Reviewer One",
      "--db",
      "x.db",
    ]);
    expect(calls).toEqual([
      [
        "replay",
        {
          population,
          fulfiller: "f.ts",
          contracts: ["a.ts"],
          dryRun: false,
          live: true,
          maxUsd: 2.5,
          answers: "answers.jsonl",
          label: "trial",
          by: "Reviewer One",
          db: "x.db",
        },
      ],
    ]);
    expect(
      (
        await parse([
          "replay",
          population,
          "--fulfiller",
          "f.ts",
          "--contracts",
          "a.ts",
          "--dry-run",
        ])
      ).calls[0]?.[1],
    ).toMatchObject({ dryRun: true, live: false });
    expect((await parse(["replay", population, "--contracts", "a.ts"])).errors).toMatch(
      /required option '--fulfiller <module>'/,
    );

    expect((await parse(["replay", "waiting"])).calls).toEqual([
      ["replayWaiting", { db: "stillpoint.db" }],
    ]);
    expect((await parse(["replay", "waiting", "--population", "toy@2 replay"])).calls).toEqual([
      ["replayWaiting", { population: "toy@2 replay", db: "stillpoint.db" }],
    ]);
    expect(
      (
        await parse([
          "replay",
          "judge",
          "replay-run-001-1",
          "--by",
          "Reviewer One",
          "--right",
          "tone",
          "note",
          "--wrong",
          "total",
        ])
      ).calls,
    ).toEqual([
      [
        "replayJudge",
        {
          runId: "replay-run-001-1",
          by: "Reviewer One",
          right: ["tone", "note"],
          wrong: ["total"],
          db: "stillpoint.db",
        },
      ],
    ]);
    expect((await parse(["replay", "judge", "replay-run-001-1"])).errors).toMatch(
      /required option '--by <name>'/,
    );
  });

  it("lists the options of replay <population> in replay's help", () => {
    const replay = buildProgram(UNBUILT).commands.find((c) => c.name() === "replay");
    let help = "";
    replay?.configureOutput({ writeOut: (text) => (help += text) }).outputHelp();
    expect(help).toContain("waiting [options]");
    expect(help).toContain("judge [options] <run>");
    expect(help).toContain("Usage: stillpoint replay [options] [population]");
    expect(help.match(/Usage:/g)).toHaveLength(1);
    for (const option of ["--fulfiller <module>", "--contracts", "--dry-run", "--max-usd"]) {
      expect(help).toContain(option);
    }
  });

  it("parses stats", async () => {
    expect((await parse(["stats"])).calls).toEqual([
      ["stats", { contracts: [], json: false, db: "stillpoint.db" }],
    ]);
    const { calls } = await parse([
      "stats",
      "--contracts",
      "a.ts",
      "b.ts",
      "--population",
      "toy@1",
      "--json",
      "--db",
      "x.db",
    ]);
    expect(calls).toEqual([
      ["stats", { contracts: ["a.ts", "b.ts"], population: "toy@1", json: true, db: "x.db" }],
    ]);
    const judged = ["--answers", "answers.jsonl", "--labels", "one.json", "two.json"];
    expect((await parse(["stats", ...judged])).calls).toEqual([
      [
        "stats",
        {
          contracts: [],
          json: false,
          answers: "answers.jsonl",
          labels: ["one.json", "two.json"],
          db: "stillpoint.db",
        },
      ],
    ]);
    const show = ["promote", "show", "toy@1", "--contracts", "a.ts", ...judged];
    expect((await parse(show)).calls[0]?.[1]).toMatchObject({
      answers: "answers.jsonl",
      labels: ["one.json", "two.json"],
    });
    const keep = ["keep", "toy@1", "--by", "x", "--reason", "y", "--case", "abc", "--contracts"];
    expect((await parse([...keep, "a.ts", ...judged])).calls[0]?.[1]).toMatchObject({
      answers: "answers.jsonl",
      labels: ["one.json", "two.json"],
    });
  });

  it("parses evals export, backlog and file", async () => {
    expect((await parse(["evals", "export", "a.ts", "--db", "x.db"])).calls).toEqual([
      ["evalsExport", { db: "x.db", contracts: ["a.ts"] }],
    ]);
    expect((await parse(["evals", "backlog", "a.ts", "b.ts"])).calls).toEqual([
      ["evalsBacklog", { contracts: ["a.ts", "b.ts"] }],
    ]);
    const filed = ["evals", "file", "run-001.6", "a.ts", "--by", "reviewer-one"];
    expect(
      (await parse([...filed, "--as", "check_eval", "--check", "receipts_sum"])).calls,
    ).toEqual([
      [
        "evalsFile",
        {
          contracts: ["a.ts"],
          caseId: "run-001.6",
          as: "check_eval",
          by: "reviewer-one",
          check: "receipts_sum",
          fields: [],
        },
      ],
    ]);
    const unchecked = await parse([
      ...filed,
      "--as",
      "cant_check",
      "--fields",
      "letter",
      "--note",
      "Tone",
    ]);
    expect(unchecked.calls[0]?.[1]).toMatchObject({ fields: ["letter"], note: "Tone" });
    expect((await parse([...filed, "--as", "elsewhere"])).errors).toMatch(/Allowed choices/);
  });

  it("parses review list and review show", async () => {
    expect((await parse(["review", "list"])).calls).toEqual([
      ["reviewList", { db: "stillpoint.db" }],
    ]);
    expect((await parse(["review", "show", "run-001", "--db", "x.db"])).calls).toEqual([
      ["reviewShow", { db: "x.db", runId: "run-001" }],
    ]);
    expect(
      (await parse(["review", "show", "run-001", "--contracts", "a.ts", "b.ts"])).calls,
    ).toEqual([
      ["reviewShow", { db: "stillpoint.db", runId: "run-001", contracts: ["a.ts", "b.ts"] }],
    ]);
  });

  it("requires a named person and the offer seen to approve", async () => {
    expect((await parse(["approve", "run-001", "--offer", "3"])).errors).toMatch(/--by/);
    expect((await parse(["approve", "run-001", "--by", "reviewer-one"])).errors).toMatch(/--offer/);
    expect((await parse(["approve", "run-001", "--by", "r", "--offer", "0"])).errors).toMatch(
      /positive integer/,
    );
    expect(
      (await parse(["approve", "run-001", "--by", "reviewer-one", "--offer", "3"])).calls,
    ).toEqual([
      [
        "approve",
        {
          db: "stillpoint.db",
          runId: "run-001",
          by: "reviewer-one",
          offer: 3,
          verdicts: [],
          answers: {},
        },
      ],
    ]);
  });

  it("reads each --answer as JSON, or as text when it isn't JSON", async () => {
    const argv = ["approve", "run-001", "--by", "r", "--offer", "3", "--answer", "thanks=true"];
    const [call] = (await parse([...argv, "register=warm", "--contracts", "c.ts"])).calls;
    expect(call?.[1]).toMatchObject({
      answers: { thanks: true, register: "warm" },
      contracts: ["c.ts"],
    });
    const correct = ["correct", "run-001", "note=Hi", "--by", "r", "--contracts", "c.ts"];
    const [corrected] = (await parse([...correct, "--answer", "thanks=false"])).calls;
    expect(corrected?.[1]).toMatchObject({ answers: { thanks: false } });
  });

  it("takes several verdicts after one --verdict", async () => {
    const argv = ["approve", "run-001", "--by", "r", "--offer", "3", "--verdict", "a=right"];
    expect((await parse([...argv, "b@lines.0.qty=wrong"])).calls).toEqual([
      [
        "approve",
        {
          db: "stillpoint.db",
          runId: "run-001",
          by: "r",
          offer: 3,
          verdicts: ["a=right", "b@lines.0.qty=wrong"],
          answers: {},
        },
      ],
    ]);
  });

  it("reads corrected values as JSON, or as text when they aren't JSON", async () => {
    const { calls } = await parse([
      "correct",
      "run-001",
      "freightCents=0",
      "description=Steel shelving unit",
      "--by",
      "reviewer-one",
      "--contracts",
      "examples/invoice/contract.ts",
      "--cite",
      "description=get_estimate-1@lines.0.description",
      "--note",
      "freightCents=The PO includes freight",
      "--override",
      "Approved by phone",
    ]);
    expect(calls).toEqual([
      [
        "correct",
        {
          db: "stillpoint.db",
          contracts: ["examples/invoice/contract.ts"],
          runId: "run-001",
          by: "reviewer-one",
          values: { freightCents: 0, description: "Steel shelving unit" },
          notes: { freightCents: "The PO includes freight" },
          cites: ["description=get_estimate-1@lines.0.description"],
          verdicts: [],
          answers: {},
          override: "Approved by phone",
        },
      ],
    ]);
  });

  it("approves the rest of a run's chain by the person named", async () => {
    expect((await parse(["approve-rest", "run-001", "--by", "r", "--db", "x.db"])).calls).toEqual([
      ["approveRest", { runId: "run-001", by: "r", db: "x.db" }],
    ]);
    expect((await parse(["approve-rest", "run-001"])).errors).toMatch(/--by/);
  });

  it("requires a reason to reject, and serves contract modules", async () => {
    expect((await parse(["reject", "run-001", "--by", "r"])).errors).toMatch(/--reason/);
    expect((await parse(["serve", "a.ts", "b.ts", "--label", "trial"])).calls).toEqual([
      [
        "serve",
        {
          modules: ["a.ts", "b.ts"],
          db: "stillpoint.db",
          label: "trial",
          answers: "stillpoint-answers.jsonl",
          liveJudgment: false,
        },
      ],
    ]);
    const live = ["serve", "a.ts", "--answers", "answers.jsonl", "--live-judgment"];
    expect((await parse(live)).calls[0]?.[1]).toMatchObject({
      answers: "answers.jsonl",
      liveJudgment: true,
    });
  });

  it("checks modules against the lockfile, which --lock moves", async () => {
    expect((await parse(["check", "a.ts", "b.ts"])).calls).toEqual([
      [
        "check",
        { modules: ["a.ts", "b.ts"], lock: "stillpoint.lock.json", write: false, rehash: false },
      ],
    ]);
    expect((await parse(["check", "a.ts", "--lock", "x.json", "--write"])).calls).toEqual([
      ["check", { modules: ["a.ts"], lock: "x.json", write: true, rehash: false }],
    ]);
    expect((await parse(["check", "a.ts", "--rehash"])).calls).toEqual([
      ["check", { modules: ["a.ts"], lock: "stillpoint.lock.json", write: false, rehash: true }],
    ]);
    expect((await parse(["check", "a.ts", "--rehash", "--write"])).errors).toMatch(
      /cannot be used/,
    );
    expect((await parse(["check"])).errors).toMatch(/missing required argument/);
  });

  it("says a command isn't built yet rather than doing nothing", async () => {
    await expect(UNBUILT.reviewList({ db: "x" })).rejects.toThrow(/isn't built yet/);
  });
});

describe("parseAssignments", () => {
  it("refuses a pair without a field, and a field given twice", () => {
    expect(() => parseAssignments(["=1"], true)).toThrow(/field=value/);
    expect(() => parseAssignments(["a=1", "a=2"], true)).toThrow(/twice/);
    expect(parseAssignments(["a=x=y"], false)).toEqual({ a: "x=y" });
  });
});
