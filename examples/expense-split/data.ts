import { z } from "zod";

export const receiptSchema = z.object({
  id: z.string(),
  description: z.string(),
  payer: z.string().describe("The person who paid the whole receipt."),
  cents: z.number().int().positive(),
  sharedBy: z.array(z.string()).min(1).describe("The people who split the receipt."),
});

export const tripSchema = z.object({
  tripId: z.string(),
  people: z.array(z.string()).min(1).describe("Everyone on the trip, whether or not they paid."),
  receipts: z.array(receiptSchema),
});

export type Receipt = z.output<typeof receiptSchema>;
export type Trip = z.output<typeof tripSchema>;

// Synthetic trips. Amounts are chosen so that some receipts divide evenly and some leave a
// remainder, which is what the splitting rule in split.ts exists for.
export const trips: ReadonlyMap<string, Trip> = new Map(
  (
    [
      {
        tripId: "trip-001",
        people: ["alpha", "bravo", "charlie"],
        receipts: [
          {
            id: "r1",
            description: "Cabin, two nights",
            payer: "alpha",
            cents: 60000,
            sharedBy: ["alpha", "bravo", "charlie"],
          },
          {
            id: "r2",
            description: "Groceries",
            payer: "bravo",
            cents: 12000,
            sharedBy: ["alpha", "bravo", "charlie"],
          },
          {
            id: "r3",
            description: "Fuel",
            payer: "charlie",
            cents: 9000,
            sharedBy: ["alpha", "charlie"],
          },
        ],
      },
      {
        tripId: "trip-002",
        people: ["alpha", "bravo", "charlie", "delta"],
        receipts: [
          {
            id: "r1",
            description: "Dinner",
            payer: "delta",
            cents: 10000,
            sharedBy: ["alpha", "bravo", "charlie"],
          },
          {
            id: "r2",
            description: "Museum tickets",
            payer: "alpha",
            cents: 8000,
            sharedBy: ["alpha", "bravo", "charlie", "delta"],
          },
          {
            id: "r3",
            description: "Taxi",
            payer: "bravo",
            cents: 2500,
            sharedBy: ["bravo", "charlie", "delta"],
          },
          {
            id: "r4",
            description: "Breakfast",
            payer: "charlie",
            cents: 4100,
            sharedBy: ["alpha", "bravo", "charlie", "delta"],
          },
        ],
      },
      {
        tripId: "trip-003",
        people: ["alpha", "bravo"],
        receipts: [
          {
            id: "r1",
            description: "Lunch",
            payer: "alpha",
            cents: 3000,
            sharedBy: ["alpha", "bravo"],
          },
          {
            id: "r2",
            description: "Coffee and snacks",
            payer: "bravo",
            cents: 3000,
            sharedBy: ["alpha", "bravo"],
          },
        ],
      },
    ] satisfies Trip[]
  ).map((trip) => [trip.tripId, trip]),
);
