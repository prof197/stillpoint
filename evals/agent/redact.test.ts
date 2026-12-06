import { describe, expect, it } from "vitest";
import { describeError, isRetryableStatus, ProviderError, redact } from "./redact.ts";

const KEY = "test-key-0123456789abcdef";

describe("redact", () => {
  it("replaces a known secret wherever it appears", () => {
    expect(redact(`sent ${KEY} and ${KEY}`, [KEY])).toBe("sent [redacted] and [redacted]");
  });

  it("ignores a secret too short to be a key, which would redact ordinary words", () => {
    expect(redact("a short word", ["short"])).toBe("a short word");
  });

  it("replaces what looks like a key even when the value isn't known", () => {
    const cases: [string, string][] = [
      ["Authorization: Bearer abc.def-ghi", "Authorization: [redacted]"],
      [
        "GET /v1/models?key=AIzaSyFakeFakeFakeFake&alt=json",
        "GET /v1/models?key=[redacted]&alt=json",
      ],
      ['{"x-api-key": "abc123def456"}', '{"x-api-key": "[redacted]"}'],
      ["x-goog-api-key=zzzzzzzz", "x-goog-api-key=[redacted]"],
      ["used sk-proj-abcdefgh12345678 today", "used [redacted] today"],
      ["used AIzaSyFakeFakeFakeFake today", "used [redacted] today"],
    ];
    for (const [text, expected] of cases) expect(redact(text)).toBe(expected);
  });
});

describe("ProviderError", () => {
  it("is redacted when it's made and keeps no cause", () => {
    const error = new ProviderError(`HTTP 401 for ${KEY}`, { secrets: [KEY], retryable: false });
    expect(error.message).toBe("HTTP 401 for [redacted]");
    expect(error.stack).not.toContain(KEY);
    expect(error.cause).toBeUndefined();
  });

  it("retries only what could go differently", () => {
    expect([400, 401, 403, 404, 413, 429, 500, 502, 503, 529].map(isRetryableStatus)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
  });

  it("describes anything thrown without the key", () => {
    expect(describeError(new Error(`bad ${KEY}`), [KEY])).toBe("Error: bad [redacted]");
    expect(describeError(`plain ${KEY}`, [KEY])).toBe("plain [redacted]");
  });
});
