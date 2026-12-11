import { describe, expect, it } from "vitest";
import { parseReplayPopulation, populationKey, replayPopulationKey } from "./population.ts";

describe("replay population keys", () => {
  const run = {
    contract: { name: "invoice", version: 2 },
    fulfiller: { name: "plain", version: 1, configHash: "cfg-1" },
    label: "nightly",
  };

  it("ends the live key with replay, and parses back to it", () => {
    const key = replayPopulationKey(run);
    expect(key).toBe("invoice@2 fulfiller=plain@1#cfg-1 label=nightly replay");
    expect(parseReplayPopulation(key)).toEqual({ live: populationKey(run) });
  });

  it("reads a live key as no replay", () => {
    expect(parseReplayPopulation(populationKey(run))).toBeUndefined();
    expect(parseReplayPopulation("invoice@2")).toBeUndefined();
    expect(parseReplayPopulation(" replay")).toBeUndefined();
  });
});
