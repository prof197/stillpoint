import { MemoryLedger } from "stillpoint";
import { SqliteLedger } from "stillpoint/sqlite";
import { expect, it } from "vitest";

it("resolves each package entry point by name", async () => {
  const ledger = SqliteLedger.open(":memory:");
  expect(await ledger.runs()).toEqual(await new MemoryLedger().runs());
  ledger.close();
});
