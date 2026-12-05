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

// A synthetic gift ledger for the Example Fund. Two gifts sit either side of the $250 line,
// where the goods-or-services statement starts to be required.
export const gifts: ReadonlyMap<string, Gift> = new Map(
  (
    [
      {
        giftId: "gift-001",
        donorName: "Alpha Sample",
        giftCents: 50000,
        giftDate: "2026-03-14",
        received: [],
      },
      {
        giftId: "gift-002",
        donorName: "Bravo Sample",
        giftCents: 100000,
        giftDate: "2026-04-02",
        received: [{ description: "Two seats at the spring dinner", cents: 12000 }],
      },
      {
        giftId: "gift-003",
        donorName: "Charlie Sample",
        giftCents: 10000,
        giftDate: "2026-05-20",
        received: [],
      },
      {
        giftId: "gift-004",
        donorName: "Delta Sample",
        giftCents: 24999,
        giftDate: "2026-06-01",
        received: [],
      },
      {
        giftId: "gift-005",
        donorName: "Echo Sample",
        giftCents: 25000,
        giftDate: "2026-06-15",
        received: [],
      },
      {
        giftId: "gift-006",
        donorName: "Foxtrot Sample",
        giftCents: 30000,
        giftDate: "2026-07-09",
        received: [
          { description: "A tote bag", cents: 2000 },
          { description: "A framed print", cents: 3000 },
        ],
      },
    ] satisfies Gift[]
  ).map((gift) => [gift.giftId, gift]),
);
