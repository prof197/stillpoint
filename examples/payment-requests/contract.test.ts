import { dependenciesOf, payloadHash } from "stillpoint";
import { describe, expect, it } from "vitest";
import { outbox, sendPaymentRequests } from "./act.ts";
import { contract } from "./contract.ts";
import { dollars, matchRequests } from "./requests.ts";

const request = (payer: string, payee: string, cents: number) => ({ payer, payee, cents });

describe("dollars", () => {
  it("writes cents as dollars with two decimals and no separators", () => {
    expect(dollars(22591)).toBe("$225.91");
    expect(dollars(12000)).toBe("$120.00");
    expect(dollars(5)).toBe("$0.05");
    expect(dollars(123456789)).toBe("$1234567.89");
  });
});

describe("matchRequests", () => {
  const transfers = [
    { from: "bravo", to: "alpha", cents: 12000 },
    { from: "charlie", to: "alpha", cents: 19500 },
  ];

  it("matches in any order", () => {
    expect(
      matchRequests(transfers, [
        request("charlie", "alpha", 19500),
        request("bravo", "alpha", 12000),
      ]),
    ).toEqual({ unrequested: [], unmatched: [] });
  });

  it("finds a transfer with no request and a request twice for one transfer", () => {
    expect(
      matchRequests(transfers, [
        request("bravo", "alpha", 12000),
        request("bravo", "alpha", 12000),
      ]),
    ).toEqual({ unrequested: [transfers[1]], unmatched: [1] });
  });
});

describe("the contract", () => {
  it("reads only the netting's transfers, and waits for it to settle", () => {
    expect(dependenciesOf(contract)).toEqual([
      {
        key: "settlement",
        contract: "settle_up",
        fields: ["transfers"],
        many: false,
        requirePriorSettlement: true,
      },
    ]);
  });
});

describe("send_payment_requests", () => {
  const payload = {
    requests: [
      { payer: "bravo", payee: "alpha", cents: 12000, note: "Please pay alpha $120.00." },
      { payer: "charlie", payee: "alpha", cents: 19500, note: "Please pay alpha $195.00." },
    ],
  };

  it("writes each request to the outbox under a synthetic id", async () => {
    outbox.length = 0;
    expect(await sendPaymentRequests.perform(payload)).toEqual({
      sent: ["request-001", "request-002"],
    });
    expect(outbox).toEqual([
      { id: "request-001", ...payload.requests[0] },
      { id: "request-002", ...payload.requests[1] },
    ]);
  });

  it("binds an approval to the exact requests, whatever their key order", () => {
    const [first, second] = payload.requests;
    const reordered = {
      requests: [{ note: first?.note, cents: 12000, payee: "alpha", payer: "bravo" }, second],
    };
    expect(payloadHash(sendPaymentRequests, reordered)).toBe(
      payloadHash(sendPaymentRequests, payload),
    );
    const changed = { requests: [{ ...first, cents: 12001 }, second] };
    expect(payloadHash(sendPaymentRequests, changed)).not.toBe(
      payloadHash(sendPaymentRequests, payload),
    );
  });
});
