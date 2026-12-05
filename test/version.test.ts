import { readFileSync } from "node:fs";
import { STILLPOINT_VERSION } from "stillpoint";
import { describe, expect, it } from "vitest";

describe("STILLPOINT_VERSION", () => {
  it("is package.json's version", () => {
    const { version } = JSON.parse(readFileSync("package.json", "utf8")) as { version: string };
    expect(STILLPOINT_VERSION).toBe(version);
  });
});
