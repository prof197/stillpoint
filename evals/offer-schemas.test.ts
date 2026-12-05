import { offerJsonSchema } from "stillpoint";
import { describe, expect, it } from "vitest";
import { loadExamples } from "./load.ts";

// Each example's offer tool schema, committed so a change to a field's Zod schema shows up as a
// readable diff of exactly what agents are told to send.
const examples = await loadExamples(new URL("../examples/", import.meta.url));

describe("offer tool schemas", () => {
  it.each(examples.map((example) => [example.contract.name, example] as const))(
    "%s",
    async (name, example) => {
      const schema = `${JSON.stringify(offerJsonSchema(example.contract), null, 2)}\n`;
      await expect(schema).toMatchFileSnapshot(`./schemas/${name}.json`);
    },
  );
});
