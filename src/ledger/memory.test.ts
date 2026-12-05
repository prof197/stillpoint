import { describe, expect, it } from "vitest";
import { describeLedgerConformance } from "./conformance.ts";
import { MemoryLedger } from "./memory.ts";
import { majorOf, populationKey } from "./population.ts";

describeLedgerConformance("MemoryLedger", () => new MemoryLedger());

describe("populationKey", () => {
  const contract = { name: "expense_split", version: 2 };

  it("keys a client's runs by its name, major version and label", () => {
    expect(
      populationKey({ contract, client: { name: "example-client", version: "3.4.1" }, label: "a" }),
    ).toBe("expense_split@2 client=example-client@3 label=a");
  });

  it("keys the run wrapper's runs by fulfiller, version and configuration hash", () => {
    expect(
      populationKey({ contract, fulfiller: { name: "scripted", version: 1, configHash: "abc" } }),
    ).toBe("expense_split@2 fulfiller=scripted@1#abc");
  });

  it("starts a new population with each contract version", () => {
    expect(populationKey({ contract: { ...contract, version: 3 } })).not.toBe(
      populationKey({ contract }),
    );
  });
});

describe("majorOf", () => {
  it("takes the major version, or the minor while the major is 0", () => {
    expect(majorOf("2.1.0")).toBe("2");
    expect(majorOf("v2.9")).toBe("2");
    expect(majorOf("0.4.2")).toBe("0.4");
    expect(majorOf("1.0.0-beta.1")).toBe("1");
  });

  it("counts a version that isn't semver whole", () => {
    expect(majorOf("2026-11")).toBe("2026-11");
    expect(majorOf("nightly")).toBe("nightly");
  });
});
