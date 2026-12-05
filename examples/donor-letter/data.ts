import { readFileSync } from "node:fs";
import { z } from "zod";

export const giftSchema = z.object({
  giftId: z.string(),
  donorName: z.string(),
  giftCents: z.number().int().positive(),
  giftDate: z.iso.date(),
  received: z
    .array(z.object({ description: z.string(), cents: z.number().int().positive() }))
    .describe("What the donor received in return for the gift, if anything, with each value."),
});

export type Gift = z.output<typeof giftSchema>;

// The data lives in JSON beside this module, read when it loads rather than imported, so it
// isn't part of the code the contract's fingerprint covers: editing data needs no version bump.
function readData<T>(file: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readFileSync(new URL(`./data/${file}`, import.meta.url), "utf8")));
}

// A synthetic gift ledger for the Example Fund. Two gifts sit either side of the $250 line,
// where the goods-or-services statement starts to be required.
export const gifts: ReadonlyMap<string, Gift> = new Map(
  readData("gifts.json", z.array(giftSchema)).map((gift) => [gift.giftId, gift]),
);
