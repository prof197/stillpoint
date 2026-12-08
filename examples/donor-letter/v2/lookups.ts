import { lookup } from "stillpoint";
import { z } from "zod";
import { giftSchema, gifts } from "./data.ts";

export const findGift = lookup({
  name: "find_gift",
  description: "One gift by its id: the donor, the amount, the date and what the donor received.",
  input: z.object({ giftId: z.string().describe("The gift's id, such as gift-001.") }),
  output: giftSchema,
  run: ({ giftId }) => {
    const gift = gifts.get(giftId);
    if (gift === undefined) throw new Error(`No gift has the id "${giftId}".`);
    return gift;
  },
});
