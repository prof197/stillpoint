import { describe, expect, it } from "vitest";
import { biomeFormat, FORMAT_TIMEOUT_MS, type FormatAttempt } from "./format.ts";

const hung = () => Object.assign(new Error("spawnSync biome ETIMEDOUT"), { code: "ETIMEDOUT" });

/** Attempts that play out the given steps in order: a string is formatted text, else it throws. */
function scripted(steps: readonly (string | Error)[]) {
  const calls: [string, number][] = [];
  const attempt: FormatAttempt = (_text, path, timeout) => {
    calls.push([path, timeout]);
    const step = steps[calls.length - 1];
    if (step === undefined) throw new Error("no more steps");
    if (step instanceof Error) throw step;
    return step;
  };
  return { attempt, calls };
}

describe("biomeFormat", () => {
  it("formats the real file the way the lint step wants it", () => {
    expect(biomeFormat('{"a":[1,2]}', "evals/gates/results.json")).toBe('{ "a": [1, 2] }\n');
  });

  it("gives each attempt the timeout, and retries a hang once, saying so", () => {
    const { attempt, calls } = scripted([hung(), "formatted\n"]);
    const warnings: string[] = [];
    expect(biomeFormat("x", "evals/r.json", attempt, (line) => warnings.push(line))).toBe(
      "formatted\n",
    );
    expect(calls).toEqual([
      ["evals/r.json", FORMAT_TIMEOUT_MS],
      ["evals/r.json", FORMAT_TIMEOUT_MS],
    ]);
    expect(warnings).toEqual(["biome format evals/r.json hung past 20s; trying once more"]);
  });

  it("fails, naming the file, when it hangs twice", () => {
    const { attempt } = scripted([hung(), hung()]);
    expect(() => biomeFormat("x", "evals/r.json", attempt, () => {})).toThrow(
      "biome format evals/r.json hung past 20s twice; nothing was written",
    );
  });

  it("never retries a formatter that failed for another reason", () => {
    const broken = new Error("Command failed: biome format");
    const { attempt, calls } = scripted([broken, "formatted\n"]);
    expect(() => biomeFormat("x", "evals/r.json", attempt, () => {})).toThrow(broken);
    expect(calls).toHaveLength(1);
  });
});
