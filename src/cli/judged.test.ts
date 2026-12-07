import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CommandFailure } from "./handlers.ts";
import { readJudgedFiles } from "./judged.ts";

const KEY = "c".repeat(64);
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function files(contents: Record<string, string>): (name: string) => string {
  const dir = mkdtempSync(join(tmpdir(), "stillpoint-judged-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(contents)) writeFileSync(join(dir, name), text);
  return (name) => join(dir, name);
}

function problemsOf(read: () => unknown): readonly string[] {
  try {
    read();
  } catch (error) {
    expect(error).toBeInstanceOf(CommandFailure);
    return (error as CommandFailure).problems;
  }
  throw new Error("expected a CommandFailure");
}

describe("--answers and --labels", () => {
  it("read nothing when neither is given and no default file exists", () => {
    const path = files({});
    const defaults = { answers: path("stillpoint-answers.jsonl"), labels: path("labels.json") };
    expect(readJudgedFiles({}, defaults)).toEqual({});
  });

  it("read the default files when no flag names others", () => {
    const entry = {
      key: KEY,
      model: { provider: "anthropic", id: "model-a" },
      answers: { warm: true },
      costUsd: 0,
      at: "2026-03-02T09:00:00Z",
    };
    const label = {
      labeledBy: "Reviewer One",
      at: "2026-03-02T09:00:00Z",
      contract: { name: "toy_order", version: 1 },
      labels: [{ key: KEY, answers: { warm: false } }],
    };
    const path = files({
      "stillpoint-answers.jsonl": `${JSON.stringify(entry)}\n`,
      "labels.json": JSON.stringify(label),
    });
    const defaults = { answers: path("stillpoint-answers.jsonl"), labels: path("labels.json") };
    const read = readJudgedFiles({}, defaults);
    expect(read.answers?.(KEY)).toEqual({ warm: true });
    expect(read.blindLabels?.map((file) => file.labeledBy)).toEqual(["Reviewer One"]);
    // A named file replaces the default rather than joining it, and a missing one is refused.
    expect(problemsOf(() => readJudgedFiles({ labels: [path("other.json")] }, defaults))).toEqual([
      `--labels ${path("other.json")}: no such file`,
    ]);
  });

  it("refuse a named file that's missing, rather than read it as empty", () => {
    const path = files({});
    expect(
      problemsOf(() => readJudgedFiles({ answers: path("a.jsonl"), labels: [path("l.json")] })),
    ).toEqual([
      `--answers ${path("a.jsonl")}: no such file`,
      `--labels ${path("l.json")}: no such file`,
    ]);
  });

  it("refuse a cache line or label file that doesn't parse, naming it", () => {
    const path = files({
      "a.jsonl": "{not json\n",
      "l.json": JSON.stringify({ labeledBy: "Reviewer One", labels: [] }),
    });
    const problems = problemsOf(() =>
      readJudgedFiles({ answers: path("a.jsonl"), labels: [path("l.json")] }),
    );
    expect(problems).toEqual([
      `--answers ${path("a.jsonl")}:1: not JSON`,
      expect.stringMatching(new RegExp(`^--labels ${path("l.json")}: not a label file`)),
    ]);
  });

  it("look answers up by request key, and keep each label file apart", () => {
    const entry = {
      key: KEY,
      model: { provider: "anthropic", id: "model-a" },
      answers: { warm: true },
      costUsd: 0,
      at: "2026-03-02T09:00:00Z",
    };
    const label = (labeledBy: string) => ({
      labeledBy,
      at: "2026-03-02T09:00:00Z",
      contract: { name: "toy_order", version: 1 },
      labels: [{ key: KEY, answers: { warm: false } }],
    });
    const path = files({
      "a.jsonl": `${JSON.stringify(entry)}\n`,
      "one.json": JSON.stringify(label("Reviewer One")),
      "two.json": JSON.stringify(label("Reviewer Two")),
    });
    const read = readJudgedFiles({
      answers: path("a.jsonl"),
      labels: [path("one.json"), path("two.json")],
    });
    expect(read.answers?.(KEY)).toEqual({ warm: true });
    expect(read.answers?.("d".repeat(64))).toBeUndefined();
    expect(read.blindLabels?.map((file) => file.labeledBy)).toEqual([
      "Reviewer One",
      "Reviewer Two",
    ]);
  });
});
