import { lookup } from "stillpoint";
import { z } from "zod";

// Synthetic jobs. Every amount is whole cents, before tax.

const cents = z.number().int().nonnegative();

export const poSchema = z.object({
  poId: z.string(),
  customer: z.string(),
  amountCents: cents.describe("What the PO allows, before tax and freight."),
  includesFreight: z
    .boolean()
    .describe("Whether the PO's amount already pays for freight, so none is billed on top."),
});

export const estimateSchema = z.object({
  estimateId: z.string(),
  lines: z.array(
    z.object({
      description: z.string(),
      quantity: z.number().int().positive(),
      unitCents: cents,
    }),
  ),
  freightCents: cents.describe("The freight the estimate quoted."),
});

export const billedSchema = z.object({
  invoices: z.array(
    z.object({ invoiceId: z.string(), subtotalCents: cents.describe("Before tax and freight.") }),
  ),
});

interface Job {
  readonly po: z.input<typeof poSchema>;
  readonly estimate: z.input<typeof estimateSchema>;
  readonly billed: z.input<typeof billedSchema>;
}

export const JOBS: ReadonlyMap<string, Job> = new Map<string, Job>([
  [
    "job-001",
    {
      po: {
        poId: "po-001",
        customer: "Sample Builders",
        amountCents: 400_000,
        includesFreight: false,
      },
      estimate: {
        estimateId: "est-001",
        lines: [
          { description: "Steel shelving unit", quantity: 4, unitCents: 60_000 },
          { description: "Installation labor, hours", quantity: 16, unitCents: 7_500 },
          { description: "Anchor bolt kit", quantity: 4, unitCents: 2_500 },
        ],
        freightCents: 15_000,
      },
      billed: { invoices: [] },
    },
  ],
  [
    "job-002",
    {
      po: {
        poId: "po-002",
        customer: "Example Homes",
        amountCents: 300_000,
        includesFreight: true,
      },
      estimate: {
        estimateId: "est-002",
        lines: [
          { description: "Concrete, cubic yards", quantity: 10, unitCents: 15_000 },
          { description: "Rebar, tons", quantity: 2, unitCents: 50_000 },
          { description: "Pump truck, days", quantity: 1, unitCents: 50_000 },
        ],
        freightCents: 20_000,
      },
      billed: { invoices: [{ invoiceId: "inv-002-1", subtotalCents: 150_000 }] },
    },
  ],
  [
    "job-003",
    {
      po: {
        poId: "po-003",
        customer: "Placeholder Properties",
        amountCents: 200_000,
        includesFreight: false,
      },
      estimate: {
        estimateId: "est-003",
        lines: [
          { description: "Exterior paint, gallons", quantity: 20, unitCents: 4_500 },
          { description: "Painting labor, hours", quantity: 24, unitCents: 5_000 },
        ],
        freightCents: 5_000,
      },
      billed: { invoices: [] },
    },
  ],
]);

function jobFor(jobId: string): Job {
  const job = JOBS.get(jobId);
  if (job === undefined) throw new Error(`No job "${jobId}".`);
  return job;
}

const jobArgs = z.object({ jobId: z.string().describe("The job's id, such as job-001.") });

export const getPo = lookup({
  name: "get_po",
  description:
    "The job's purchase order: its amount before tax and freight, and whether that amount already includes freight.",
  input: jobArgs,
  output: poSchema,
  run: ({ jobId }) => jobFor(jobId).po,
});

export const getEstimate = lookup({
  name: "get_estimate",
  description:
    "The job's estimate: each line's description, quantity and unit price in cents, and the quoted freight.",
  input: jobArgs,
  output: estimateSchema,
  run: ({ jobId }) => jobFor(jobId).estimate,
});

export const getBilled = lookup({
  name: "get_billed",
  description:
    "The invoices already sent for the job, each with its subtotal before tax and freight.",
  input: jobArgs,
  output: billedSchema,
  run: ({ jobId }) => jobFor(jobId).billed,
});
