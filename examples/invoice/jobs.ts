import { readFileSync } from "node:fs";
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

const lineSchema = z.object({
  description: z.string(),
  quantity: z.number().int().positive(),
  unitCents: cents,
});

export const estimateSchema = z.object({
  estimateId: z.string(),
  lines: z.array(lineSchema),
  freightCents: cents.describe("The freight the estimate quoted."),
});

// Whole lines only: a line is delivered in full or not yet, which is all the contract's rules
// need, so partial deliveries are left out.
export const deliveriesSchema = z.object({
  lines: z.array(
    z.object({
      description: z.string().describe("The estimate line's description."),
      delivered: z.boolean().describe("Whether the line is delivered in full."),
    }),
  ),
});

export const billedSchema = z.object({
  invoices: z.array(
    z.object({
      invoiceId: z.string(),
      lines: z.array(lineSchema).describe("The estimate lines the invoice billed."),
      subtotalCents: cents.describe("Before tax and freight."),
      freightCents: cents.describe("The freight the invoice billed; 0 if none."),
    }),
  ),
});

const jobSchema = z.object({
  jobId: z.string(),
  po: poSchema,
  estimate: estimateSchema,
  deliveries: deliveriesSchema,
  billed: billedSchema,
});
type Job = z.output<typeof jobSchema>;

// The data lives in JSON beside this module, read when it loads rather than imported, so it
// isn't part of the code the contract's fingerprint covers: editing data needs no version bump.
function readData<T>(file: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(readFileSync(new URL(`./data/${file}`, import.meta.url), "utf8")));
}

export const JOBS: ReadonlyMap<string, Job> = new Map(
  readData("jobs.json", z.array(jobSchema)).map((job) => [job.jobId, job]),
);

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

export const getDeliveries = lookup({
  name: "get_deliveries",
  description:
    "Which of the job's estimate lines are delivered: one entry per estimate line, in the estimate's order, each with its description and whether it's delivered in full.",
  input: jobArgs,
  output: deliveriesSchema,
  run: ({ jobId }) => jobFor(jobId).deliveries,
});

export const getBilled = lookup({
  name: "get_billed",
  description:
    "The invoices already sent for the job, each with the estimate lines it billed, its subtotal before tax and freight, and the freight it billed.",
  input: jobArgs,
  output: billedSchema,
  run: ({ jobId }) => jobFor(jobId).billed,
});
