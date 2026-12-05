import { lookup } from "stillpoint";
import { z } from "zod";
import { tripSchema, trips } from "./data.ts";

export const getExpenses = lookup({
  name: "get_expenses",
  description: "Everyone on one trip and every receipt: who paid, how many cents, who shares it.",
  input: z.object({ tripId: z.string().describe("The trip's id, such as trip-001.") }),
  output: tripSchema,
  run: ({ tripId }) => {
    const trip = trips.get(tripId);
    if (trip === undefined) throw new Error(`No trip has the id "${tripId}".`);
    return trip;
  },
});
