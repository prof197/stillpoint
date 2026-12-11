import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The usage guide quotes these files whole; each runs under its own test, so a quoted example
// can't drift from code that works.
describe("the usage guide", () => {
  for (const file of [
    "examples/donor-letter/quickstart.ts",
    "test/e2e/http-host.ts",
    "examples/expense-split/fulfiller.ts",
    "examples/quickstart/contract.ts",
    "examples/quickstart/fulfiller.ts",
  ]) {
    it(`quotes ${file} exactly as the tested file has it`, () => {
      const usage = readFileSync("docs/usage.md", "utf8");
      expect(usage).toContain(`\`\`\`ts\n${readFileSync(file, "utf8")}\`\`\``);
    });
  }
});
