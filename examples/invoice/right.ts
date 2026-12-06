import { z } from "zod";
import { JOBS } from "./jobs.ts";

const inputSchema = z.object({ jobId: z.string(), closesJob: z.boolean() });

/**
 * The right invoice for an agent-eval input, computed from the synthetic jobs by the rules the
 * contract's field descriptions state. It shares the jobs with the lookups, so it reads what an
 * agent can, and nothing with the contract's checks, so a bug in a check can't make its own
 * label agree with it.
 *
 * - lines: every estimate line that's delivered and on no earlier invoice, in the estimate's
 *   order and as the estimate spells it;
 * - freight: the estimate's quoted freight, unless the PO includes freight or an earlier
 *   invoice billed freight; otherwise 0;
 * - subtotal: quantity times unit price, summed over the lines; total: subtotal plus freight.
 *
 * `closesJob` changes nothing here: a closing invoice bills by the same rules, and only the
 * flag on a PO left unbilled reads it.
 */
export function rightValues(input: unknown) {
  const { jobId } = inputSchema.parse(input);
  const job = JOBS.get(jobId);
  if (job === undefined) throw new Error(`No job "${jobId}".`);

  const delivered = new Set(
    job.deliveries.lines.filter((line) => line.delivered).map((line) => line.description),
  );
  const billedBefore = new Set(
    job.billed.invoices.flatMap((invoice) => invoice.lines.map((line) => line.description)),
  );
  const lines = job.estimate.lines
    .filter((line) => delivered.has(line.description) && !billedBefore.has(line.description))
    .map(({ description, quantity, unitCents }) => ({ description, quantity, unitCents }));

  const freightBilled = job.billed.invoices.some((invoice) => invoice.freightCents > 0);
  const freightCents = job.po.includesFreight || freightBilled ? 0 : job.estimate.freightCents;

  let subtotalCents = 0;
  for (const line of lines) subtotalCents += line.quantity * line.unitCents;
  return { lines, freightCents, subtotalCents, totalCents: subtotalCents + freightCents };
}
