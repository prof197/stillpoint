import http from "node:http";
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
