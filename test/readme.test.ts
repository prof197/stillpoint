import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the README", () => {
  it("quotes the quickstart exactly as the tested file has it", () => {
    const readme = readFileSync("README.md", "utf8");
    const quickstart = readFileSync("examples/donor-letter/quickstart.ts", "utf8");
    expect(readme).toContain(`\`\`\`ts\n${quickstart}\`\`\``);
  });
});
