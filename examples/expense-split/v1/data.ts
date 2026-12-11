import { readFileSync } from "node:fs";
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

// The data lives in JSON beside this module, read when it loads rather than imported, so it
// isn't part of the code the contract's fingerprint covers: editing data needs no version bump.
function readData<T>(file: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readFileSync(new URL(`./data/${file}`, import.meta.url), "utf8")));
}

// Synthetic trips. Amounts are chosen so that some receipts divide evenly and some leave a
// remainder, which is what the splitting rule in split.ts exists for.
export const trips: ReadonlyMap<string, Trip> = new Map(
  readData("trips.json", z.array(tripSchema)).map((trip) => [trip.tripId, trip]),
);
