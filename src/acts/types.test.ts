import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type Act, payloadHash } from "./index.ts";

const requests = z.array(z.object({ payer: z.string(), payee: z.string(), cents: z.number() }));

const send: Act<typeof requests> = {
  name: "send_requests",
  description: "Sends each payer a request for what they owe.",
  payload: requests,
  perform: async () => ({ sent: 0 }),
};

describe("payloadHash", () => {
  const payload = [{ payer: "ann", payee: "bo", cents: 500 }];

  it("binds the exact payload, whatever its keys' order", () => {
    expect(payloadHash(send, [{ cents: 500, payee: "bo", payer: "ann" }])).toBe(
      payloadHash(send, payload),
    );
    expect(payloadHash(send, [{ ...payload[0], cents: 501 }])).not.toBe(payloadHash(send, payload));
  });

  it("binds the act too, so another act can't borrow the approval", () => {
    expect(payloadHash({ ...send, name: "record_requests" }, payload)).not.toBe(
      payloadHash(send, payload),
    );
  });

  it("refuses a payload the act's schema rejects", () => {
    expect(() => payloadHash(send, [{ payer: "ann" }])).toThrow();
  });
});
