import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const TOY = fileURLToPath(new URL("./toy-contract.ts", import.meta.url));

/** The real `stillpoint` command from source, with the environment given and nothing else. */
function stillpoint(args: readonly string[], env: Record<string, string>) {
  return new Promise<{ code: number | null; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [
        "--conditions=source",
        "--experimental-strip-types",
        "--disable-warning=ExperimentalWarning",
        join(ROOT, "src/cli/main.ts"),
        ...args,
      ],
      { cwd: ROOT, env },
      (error, _stdout, stderr) => {
        resolve({ code: error === null ? 0 : (error.code as number | null), stderr });
      },
    );
  });
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("stillpoint serve --live-judgment", () => {
  it("refuses to serve a judged contract without the pinned model's key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stillpoint-serve-"));
    dirs.push(dir);
    const db = join(dir, "runs.db");
    const { code, stderr } = await stillpoint(
      ["serve", TOY, "--db", db, "--answers", join(dir, "answers.jsonl"), "--live-judgment"],
      { PATH: process.env.PATH ?? "" },
    );
    expect(code).toBe(1);
    expect(stderr.trim()).toBe("Live judgment needs ANTHROPIC_API_KEY in the environment");
    // Refused before anything was opened.
    expect(existsSync(db)).toBe(false);
  }, 20_000);
});
