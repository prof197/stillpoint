import type { Act } from "stillpoint";
import { z } from "zod";

const payload = z.object({
  requests: z.array(
    z.object({
      payer: z.string().min(1),
      payee: z.string().min(1),
      cents: z.number().int().positive(),
      note: z.string().min(1),
    }),
  ),
});

/** A request as the outbox holds it once sent, with the id it was sent under. */
export interface SentRequest {
  readonly id: string;
  readonly payer: string;
  readonly payee: string;
  readonly cents: number;
  readonly note: string;
}

/**
 * Where sent requests land. It stands in for a payment service: in the example nothing leaves
 * the process, but the act is declared as though it did, so it runs only under a person's
 * approval of its exact payload and only once the runs it draws on have settled.
 */
export const outbox: SentRequest[] = [];

/** Sends each settled request to its payer. Payload: the settled run's `requests`. */
export const sendPaymentRequests: Act<typeof payload, { readonly sent: readonly string[] }> = {
  name: "send_payment_requests",
  description:
    "Sends each settled payment request to its payer. A sent request can't be taken back.",
  payload,
  async perform({ requests }) {
    const sent: string[] = [];
    for (const request of requests) {
      const id = `request-${String(outbox.length + 1).padStart(3, "0")}`;
      outbox.push({ id, ...request });
      sent.push(id);
    }
    return { sent };
  },
};
