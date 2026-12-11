import type { z } from "zod";

/**
 * A stub in place of your model call, so the example runs with no key. It adds tax at 8% to
 * every proposal, whatever the client's terms: the mistake the contract's check is there for.
 */
export const llm = {
  async parse<S extends z.ZodType>(
    schema: S,
    context: {
      readonly proposal: { readonly subtotalCents: number };
      readonly client: { readonly taxIncluded: boolean };
    },
  ): Promise<z.output<S>> {
    const subtotal = context.proposal.subtotalCents;
    const taxCents = Math.round(subtotal * 0.08);
    return schema.parse({ taxCents, totalCents: subtotal + taxCents });
  },
};
