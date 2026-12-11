import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RunResult } from "../agent/results.ts";
import { byCodePoint } from "../load.ts";

/**
 * The exhibits the docs show: a moment a check stopped an answer that passed the schema, read
 * from a committed run's ledger so every value in it is the one the run recorded. Each renders
 * to the Markdown block between its markers; links are relative to the repository root, and
 * the caller rebases them for a document elsewhere.
 */

const findingSchema = z.object({
  checkId: z.string(),
  severity: z.string(),
  path: z.array(z.string()),
  message: z.string(),
});
const eventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("lookup_called"),
    seq: z.number(),
    lookup: z.string(),
    result: z.object({ ok: z.boolean(), sourceId: z.string().optional(), content: z.unknown() }),
  }),
  z.object({
    type: z.literal("offer_made"),
    seq: z.number(),
    by: z.object({ kind: z.string() }),
    draft: z.object({
      values: z.record(z.string(), z.unknown()),
      citations: z.record(z.string(), z.array(z.object({ source: z.string() }))),
    }),
    validation: z.object({ findings: z.array(findingSchema) }),
  }),
  z.object({
    type: z.literal("reviewed"),
    seq: z.number(),
    by: z.object({ kind: z.string() }),
    changes: z.array(z.object({ field: z.string(), before: z.unknown(), after: z.unknown() })),
  }),
]);
type Event = z.output<typeof eventSchema>;
type Offer = Extract<Event, { type: "offer_made" }>;

/** The events an exhibit reads, in order; the rest of the ledger is left as it is. */
function readRun(ledgersDir: string, contract: string, runId: string): Event[] {
  const text = readFileSync(join(ledgersDir, contract, `${runId}.jsonl`), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string })
    .filter((event) => ["lookup_called", "offer_made", "reviewed"].includes(event.type))
    .map((event) => eventSchema.parse(event));
}

function lookupContent<S extends z.ZodType>(events: Event[], name: string, schema: S): z.output<S> {
  const call = events.find((event) => event.type === "lookup_called" && event.lookup === name);
  if (call?.type !== "lookup_called") throw new Error(`No ${name} call in the run`);
  return schema.parse(call.result.content);
}

function agentOffers(events: Event[]): Offer[] {
  return events.filter(
    (event): event is Offer => event.type === "offer_made" && event.by.kind === "agent",
  );
}

function finding(offer: Offer, checkId: string): z.output<typeof findingSchema> {
  const found = offer.validation.findings.find((f) => f.checkId === checkId);
  if (found === undefined) throw new Error(`The offer drew no ${checkId}`);
  return found;
}

export function dollars(cents: number): string {
  const sign = cents < 0 ? "−" : "";
  return `${sign}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
}

const signed = (cents: number) => (cents > 0 ? `+${dollars(cents)}` : dollars(cents));
const quote = (text: string) => `“${text}”`;
const stoppedBy = (f: z.output<typeof findingSchema>) =>
  `\`${f.checkId}\`, a ${f.severity}: ${quote(f.message)}`;
const ledgerLink = (contract: string, runId: string) =>
  `evals/agent/ledgers/${contract}/${runId}.jsonl`;

/** How-it-works' flag exhibit: freight billed on top of a PO that already includes it. */
export const FREIGHT_RUN = {
  contract: "invoice_from_po",
  runId: "run-20261206T190816228Z-024-anthropic-job-004-first",
};

export function freightExhibit(ledgersDir: string): string {
  const { contract, runId } = FREIGHT_RUN;
  const events = readRun(ledgersDir, contract, runId);
  const po = lookupContent(
    events,
    "get_po",
    z.object({ amountCents: z.number(), includesFreight: z.boolean() }),
  );
  const estimate = lookupContent(events, "get_estimate", z.object({ freightCents: z.number() }));
  const first = agentOffers(events)[0];
  if (first === undefined) throw new Error("No agent offer");
  const values = z
    .object({ freightCents: z.number(), totalCents: z.number() })
    .parse(first.draft.values);
  const citesPo = (first.draft.citations.freightCents ?? []).some((c) =>
    c.source.startsWith("get_po"),
  );
  const review = events.find((event) => event.type === "reviewed");
  if (review?.type !== "reviewed") throw new Error("No review");
  // Only freight's correction is shown: the review also corrected the total, but that label was
  // withdrawn after the run, since the input doesn't say which lines this invoice bills.
  const after = (field: string) =>
    z.number().parse(review.changes.find((c) => c.field === field)?.after);
  return [
    `An agent drafts an invoice from a purchase order. The PO is ${dollars(po.amountCents)}${po.includesFreight ? " and includes freight" : ""}; the estimate quotes ${dollars(estimate.freightCents)} of freight.`,
    "",
    "| Passed the schema, still wrong | Stopped by code | Fixed in review |",
    "| --- | --- | --- |",
    `| Freight ${dollars(values.freightCents)}, total ${dollars(values.totalCents)}${citesPo ? ", citing the PO" : ""} | ${stoppedBy(finding(first, "freight_already_in_po"))} | Freight ${dollars(after("freightCents"))} |`,
    "",
    `A flag sends the run to a person instead of back to the agent. This is a [committed eval run](${ledgerLink(contract, runId)}), where an automated reviewer holding the labeled right values stands in for the person; \`npm run replay\` judges it again with no key.`,
  ].join("\n");
}

/** how-it-works' exhibit: an owner who wasn't at the meeting, fixed by the agent itself. */
export const ATTENDEE_RUN = {
  contract: "meeting_action_items",
  runId: "run-20261206T190816228Z-074-openai-mtg-004",
};

export function attendeeExhibit(ledgersDir: string): string {
  const { contract, runId } = ATTENDEE_RUN;
  const events = readRun(ledgersDir, contract, runId);
  const transcript = lookupContent(
    events,
    "get_transcript",
    z.object({ lines: z.array(z.object({ text: z.string() })) }),
  );
  const { attendees } = lookupContent(
    events,
    "get_attendees",
    z.object({ attendees: z.array(z.string()) }),
  );
  const [first, next] = agentOffers(events);
  if (first === undefined || next === undefined) throw new Error("Expected two agent offers");
  const items = z.object({
    items: z.array(z.object({ owner: z.string(), due: z.string().optional() })),
  });
  const before = items.parse(first.draft.values).items;
  const after = items.parse(next.draft.values).items;
  const stop = finding(first, "owner_attended");
  const index = Number(stop.path.join(".").split(".")[1]);
  const flagged = before[index];
  if (flagged === undefined) throw new Error("The finding points at no item");
  const line = transcript.lines.find((l) => l.text.includes(flagged.owner));
  return [
    `An agent pulls action items from a meeting. One line of the transcript reads ${quote(line?.text ?? "")} The attendees were ${listOf(attendees)}.`,
    "",
    "| Passed the schema, still wrong | Stopped by code | Fixed by the agent |",
    "| --- | --- | --- |",
    `| ${before.length} items, item ${index + 1} owned by ${flagged.owner}${flagged.due === undefined ? ", with no due date" : ""} | ${stoppedBy(stop)} | Its next offer: ${after.length} items, owned by ${listOf(after.map((item) => item.owner))} |`,
    "",
    `A blocker goes back to the agent with its message, so the agent fixed this before any person looked ([the run](${ledgerLink(contract, runId)})).`,
  ].join("\n");
}

/** outcomes' exhibit: one trip every model split a cent differently from the contract. */
export const ONE_CENT_INPUT = { contract: "expense_split", inputId: "trip-004" };

export function oneCentExhibit(ledgersDir: string, results: readonly RunResult[]): string {
  const { contract, inputId } = ONE_CENT_INPUT;
  const runs = results
    .filter((r) => r.contract === contract && r.inputId === inputId && r.outcome.kind === "scored")
    .sort((a, b) => byCodePoint(a.model, b.model));
  const balances = z.record(z.string(), z.number());
  let trip = "";
  const rows = runs.flatMap((result) => {
    const events = readRun(ledgersDir, contract, result.runId);
    const offers = agentOffers(events);
    const first = offers[0];
    const stop = first?.validation.findings.find(
      (f) => f.checkId === "balance_is_paid_minus_share",
    );
    const fixed = offers.find((offer) => offer.validation.findings.length === 0);
    if (first === undefined || stop === undefined || fixed === undefined) return [];
    if (trip === "") {
      const receipts = lookupContent(
        events,
        "get_expenses",
        z.object({
          receipts: z.array(
            z.object({ description: z.string(), cents: z.number(), sharedBy: z.array(z.string()) }),
          ),
        }),
      ).receipts;
      trip = receipts
        .map((r) => `${r.description} (${dollars(r.cents)}), shared by ${listOf(r.sharedBy)}`)
        .join("; ");
    }
    const show = (values: Record<string, unknown>) =>
      Object.entries(balances.parse(values.balances))
        .map(([person, cents]) => `${person} ${signed(cents)}`)
        .join(", ");
    return [
      `| ${result.model} | ${show(first.draft.values)} | ${quote(stop.message)} | ${show(fixed.draft.values)} |`,
    ];
  });
  return [
    `${inputId}: ${trip}.`,
    "",
    "| Model | First balances, passed the schema | `balance_is_paid_minus_share` | Next offer |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function listOf(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** Repository-root links rebased for a document `depth` folders down. */
export function rebased(markdown: string, depth: number): string {
  if (depth === 0) return markdown;
  const up = "../".repeat(depth);
  return markdown.replaceAll("](evals/", `](${up}evals/`);
}
