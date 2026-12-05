import { coverage, type Offer, offerJsonSchema, type RunContext, validate } from "stillpoint";
import { contract } from "./contract.ts";
import { findGift } from "./lookups.ts";

// An MCP server records each lookup an agent calls; here one is recorded by hand.
const args = { giftId: "gift-001" };
const run: RunContext = {
  input: args,
  startedAt: "2026-08-01T09:00:00Z",
  sources: [{ id: "gift", kind: "lookup", lookup: "find_gift", args, content: findGift.run(args) }],
};

const cite = (at?: string) => [at === undefined ? { source: "gift" } : { source: "gift", at }];
const letter = "Dear Alpha Sample,\n\nThank you for your gift of $500.00 to the Example Fund.";

// The agent's first offer: a $500.00 gift, but no goods-or-services statement.
const first: Offer = {
  values: {
    donorName: "Alpha Sample",
    giftCents: 50000,
    giftDate: "2026-03-14",
    goodsCents: 0,
    letter,
  },
  citations: {
    donorName: cite("donorName"),
    giftCents: cite("giftCents"),
    giftDate: cite("giftDate"),
    goodsCents: cite("received"),
    letter: cite(),
  },
};
export const firstTry = validate(contract, first, run);

// The findings say what to fix, and the second offer fixes it.
const second: Offer = {
  ...first,
  values: { ...first.values, letter: `${letter} You received no goods or services in return.` },
};
export const secondTry = validate(contract, second, run);

// What the agent's offer tool accepts, and which fields no check covers.
export const toolSchema = offerJsonSchema(contract);
export const { unchecked } = coverage(contract);
