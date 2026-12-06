import { defineContract, derived, extracted, list } from "stillpoint";
import { z } from "zod";
import { getBilled, getDeliveries, getEstimate, getPo } from "./jobs.ts";

const cents = z.number().int().nonnegative();

/** What a set of lines bills before tax and freight. */
export function linesCents(
  lines: readonly { readonly quantity: number; readonly unitCents: number }[],
): number {
  return lines.reduce((sum, line) => sum + line.quantity * line.unitCents, 0);
}

/** What the job's earlier invoices billed before tax and freight. */
export function billedCents(billed: {
  readonly invoices: readonly { readonly subtotalCents: number }[];
}): number {
  return billed.invoices.reduce((sum, invoice) => sum + invoice.subtotalCents, 0);
}

/**
 * The newest recorded call for this run's job. Calls for other jobs are ignored, so an agent
 * that looked up the wrong job is judged as if it hadn't looked at all.
 */
export function latestFor<T extends { readonly args: { readonly jobId: string } }>(
  calls: readonly T[],
  jobId: string,
): T | undefined {
  return calls.findLast((call) => call.args.jobId === jobId);
}

const money = (amount: number) => (amount / 100).toFixed(2);

export const contract = defineContract({
  name: "invoice_from_po",
  version: 2,
  source: import.meta.url,
  description:
    "An invoice for one job, billing lines from the job's estimate against its purchase order.",
  input: z.object({
    jobId: z.string().min(1).describe("The job to invoice, such as job-001."),
    closesJob: z
      .boolean()
      .describe(
        "Whether this is the job's last invoice, so nothing more will be billed on its PO.",
      ),
  }),
  lookups: [getPo, getEstimate, getDeliveries, getBilled],
  fields: {
    lines: list(
      {
        description: extracted(z.string().min(1).describe("The estimate line's description.")),
        quantity: extracted(z.number().int().positive().describe("The estimate line's quantity.")),
        unitCents: extracted(cents.describe("The estimate line's unit price, in cents.")),
      },
      {
        description:
          "The lines this invoice bills, each copied from the job's estimate: every estimate line that's delivered and on no earlier invoice.",
      },
    ),
    freightCents: derived(
      cents.describe(
        "Freight billed on this invoice, in cents: the estimate's quoted freight, unless the PO includes freight or an earlier invoice billed freight; otherwise 0.",
      ),
    ),
    subtotalCents: derived(cents.describe("The sum of quantity times unit price over the lines.")),
    totalCents: derived(cents.describe("What the invoice asks for: the subtotal plus freight.")),
  },
  checks: [
    {
      // Not a gate: nearly any change to the lines would trip it, so the PO checks below could
      // never fire on a change of their own.
      id: "subtotal_is_sum_of_lines",
      severity: "blocker",
      covers: ["lines", "subtotalCents"],
      run: (v) => {
        const sum = linesCents(v.lines);
        return v.subtotalCents === sum
          ? []
          : [{ path: "subtotalCents", message: `The lines add up to ${money(sum)}` }];
      },
    },
    {
      // Covers every amount it reads: a wrong subtotal or freight makes the total disagree too.
      id: "total_is_subtotal_plus_freight",
      severity: "blocker",
      covers: ["totalCents", "subtotalCents", "freightCents"],
      run: (v) => {
        const total = v.subtotalCents + v.freightCents;
        return v.totalCents === total
          ? []
          : [
              {
                path: "totalCents",
                message: `The subtotal plus freight is ${money(total)}`,
              },
            ];
      },
    },
    {
      // Reads the lines rather than the subtotal, so it holds even when the subtotal is wrong.
      id: "billed_within_po",
      severity: "blocker",
      covers: ["lines"],
      run: (v, context) => {
        const po = latestFor(context.recorded("get_po"), context.input.jobId)?.result;
        const billed = latestFor(context.recorded("get_billed"), context.input.jobId)?.result;
        if (po === undefined || billed === undefined) {
          return [
            {
              path: "lines",
              message: "Look up the job's PO and what it has billed before invoicing against it",
            },
          ];
        }
        const after = billedCents(billed) + linesCents(v.lines);
        return after > po.amountCents
          ? [
              {
                path: "lines",
                message: `Billed so far plus these lines is ${money(after)}, over the PO's ${money(po.amountCents)}`,
              },
            ]
          : [];
      },
    },
    {
      // Matches descriptions exactly, as the deliveries spell them, so a description shortened
      // even to whole words names no delivered line.
      id: "bills_only_delivered_lines",
      severity: "blocker",
      covers: ["lines"],
      run: (v, context) => {
        const deliveries = latestFor(
          context.recorded("get_deliveries"),
          context.input.jobId,
        )?.result;
        if (deliveries === undefined) {
          return [
            {
              path: "lines",
              message:
                "Look up which of the job's estimate lines are delivered before billing them",
            },
          ];
        }
        return v.lines.flatMap((line, i) => {
          const entry = deliveries.lines.find((d) => d.description === line.description);
          if (entry?.delivered === true) return [];
          return [
            {
              path: `lines.${i}.description`,
              message:
                entry === undefined
                  ? `"${line.description}" isn't a line of the job's deliveries; copy the estimate's description exactly`
                  : `"${line.description}" isn't delivered yet`,
            },
          ];
        });
      },
    },
    {
      id: "delivered_line_unbilled",
      severity: "flag",
      covers: ["lines"],
      run: (v, context) => {
        const { jobId } = context.input;
        const deliveries = latestFor(context.recorded("get_deliveries"), jobId)?.result;
        const billed = latestFor(context.recorded("get_billed"), jobId)?.result;
        // Without both lookups a blocker has already fired.
        if (deliveries === undefined || billed === undefined) return [];
        const billedBefore = new Set(
          billed.invoices.flatMap((invoice) => invoice.lines.map((line) => line.description)),
        );
        const billedNow = new Set(v.lines.map((line) => line.description));
        return deliveries.lines
          .filter(
            (d) => d.delivered && !billedBefore.has(d.description) && !billedNow.has(d.description),
          )
          .map((d) => ({
            path: "lines",
            message: `"${d.description}" is delivered but on neither this invoice nor an earlier one`,
          }));
      },
    },
    {
      id: "freight_already_in_po",
      severity: "flag",
      covers: ["freightCents"],
      run: (v, context) => {
        const po = latestFor(context.recorded("get_po"), context.input.jobId)?.result;
        return po?.includesFreight === true && v.freightCents > 0
          ? [{ path: "freightCents", message: "The PO already includes freight" }]
          : [];
      },
    },
    {
      id: "closing_leaves_po_unbilled",
      severity: "flag",
      covers: ["lines"],
      run: (v, context) => {
        if (!context.input.closesJob) return [];
        const po = latestFor(context.recorded("get_po"), context.input.jobId)?.result;
        const billed = latestFor(context.recorded("get_billed"), context.input.jobId)?.result;
        // Without both lookups billed_within_po has already blocked.
        if (po === undefined || billed === undefined) return [];
        const left = po.amountCents - billedCents(billed) - linesCents(v.lines);
        return left > 0
          ? [
              {
                path: "lines",
                message: `This last invoice leaves ${money(left)} of the PO unbilled`,
              },
            ]
          : [];
      },
    },
  ],
});
