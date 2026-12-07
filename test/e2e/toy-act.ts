import type { Act } from "stillpoint";
import { z } from "zod";

// A synthetic act for the act commands' end-to-end test. Its outside system is an array in
// whichever process performs it, so the CLI, which only approves, never reaches it.

export const reminders = z.array(
  z.object({ to: z.string().min(1), cents: z.number().int().positive() }),
);

export const sent: z.output<typeof reminders>[] = [];

export const sendToyReminders: Act<typeof reminders, { sent: number }> = {
  name: "send_toy_reminders",
  description: "Sends each member a reminder of what they owe.",
  payload: reminders,
  perform: async (payload) => {
    sent.push(payload);
    return { sent: payload.length };
  },
};
