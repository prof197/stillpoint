import http from "node:http";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { takeNetworkAttempts } from "./setup.ts";

describe("the network block", () => {
  it("refuses fetch", async () => {
    expect(() => fetch("https://example.com")).toThrow(/may not reach the network/);
    expect(takeNetworkAttempts()).toEqual(["fetch https://example.com"]);
  });

  it("refuses sockets, which http clients use", () => {
    expect(() => http.get("http://example.com")).toThrow(/may not reach the network/);
    expect(takeNetworkAttempts()).toEqual(["socket connect"]);
  });
});

describe("property tests", () => {
  it("run with a fixed seed unless FC_SEED says otherwise", () => {
    const expected = Number(process.env.FC_SEED ?? 20_261_205);
    expect(fc.readConfigureGlobal().seed).toBe(expected);
  });
});
