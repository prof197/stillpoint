import { type AnyContract, canonicalJson } from "../contract/index.ts";
import type { Actor, Reason, StoredEvent, StoredEventOf } from "../ledger/index.ts";
import type { ReviewApi, RunDetail, RunView } from "../loop/index.ts";

/**
 * Opens the review API over a ledger file. The CLI takes it as a factory so it stays a thin
 * layer over the documented API, and so tests drive the handlers with a fake.
 */
/**
 * Opens the review API over the ledger at `db`. Only a correction needs the run's contract, to
 * judge the person's values by the rules the run started under; the other decisions read the
 * ledger alone.
 */
export type OpenReview = (
  db: string,
  contracts: readonly AnyContract[],
) => ReviewApi | Promise<ReviewApi>;

/** The queue, grouped by population in the order each first waits, oldest run first. */
export function formatWaiting(runs: readonly RunView[]): string[] {
  if (runs.length === 0) return ["No runs are waiting for review."];
  const idWidth = Math.max(...runs.map((run) => run.runId.length));
  const contractWidth = Math.max(...runs.map((run) => contractOf(run).length));
  const byPopulation = Map.groupBy(runs, (run) => run.population);
  const lines = [`${runs.length} ${runs.length === 1 ? "run waits" : "runs wait"} for review.`];
  for (const [population, waiting] of byPopulation) {
    lines.push("", population);
    for (const run of waiting) {
      const why = run.reasons.map(summarizeReason).join("; ") || "no reason recorded";
      lines.push(
        `  ${run.runId.padEnd(idWidth)}  ${contractOf(run).padEnd(contractWidth)}  ${why}`,
      );
    }
  }
  return lines;
}

/**
 * One run as a person decides it: the values of its latest offer and the source behind each,
 * that offer's findings, the reasons it waits, and the offer seq an approval names.
 */
export function formatRun(detail: RunDetail): string[] {
  const { view, draft, offerSeq, history } = detail;
  const lines = [
    `${view.runId}  ${contractOf(view)}  ${view.status}`,
    `population  ${view.population}`,
  ];
  const offer = offerAt(history, offerSeq);

  lines.push("");
  if (draft === undefined || offerSeq === undefined) {
    lines.push("No offer yet.");
  } else {
    lines.push(
      `Values (offer ${offerSeq}${offer === undefined ? "" : `, by ${actorOf(offer.by)}`})`,
    );
    const sources = sourcesOf(history);
    const paths = Object.keys(draft.citations).sort();
    const shown = new Set<string>();
    for (const [field, value] of Object.entries(draft.values)) {
      lines.push(`  ${field}  ${JSON.stringify(value)}`);
      const under = paths.filter((path) => path === field || path.startsWith(`${field}.`));
      if (under.length === 0) lines.push("    no citation");
      for (const path of under) {
        shown.add(path);
        const label = path === field ? "from" : `${path} from`;
        for (const citation of draft.citations[path] ?? []) {
          lines.push(`    ${label} ${describeCitation(citation, sources)}`);
        }
      }
    }
    const others = paths.filter((path) => !shown.has(path));
    for (const path of others) {
      for (const citation of draft.citations[path] ?? []) {
        lines.push(`  ${path} (no value) from ${describeCitation(citation, sources)}`);
      }
    }
  }

  if (offer !== undefined) {
    lines.push("", "Findings");
    const { findings, missing } = offer.validation;
    if (findings.length === 0) lines.push("  none");
    for (const finding of findings) {
      lines.push(
        `  ${finding.severity}  ${finding.checkId}  ${finding.path.join(", ")}  ${finding.message}`,
      );
    }
    if (missing.length > 0) lines.push(`  missing  ${missing.join(", ")}`);
  }

  lines.push("", "Reasons");
  if (view.reasons.length === 0) lines.push("  none recorded");
  for (const reason of view.reasons) lines.push(`  ${describeReason(reason)}`);

  if (view.status === "review" && offerSeq !== undefined) {
    lines.push(
      "",
      `To approve offer ${offerSeq}: stillpoint approve ${view.runId} --by <name> --offer ${offerSeq}`,
    );
  }
  return lines;
}

/** The offer event a seq names: the offer an approval covers. */
export function offerAt(
  history: readonly StoredEvent[],
  seq: number | undefined,
): StoredEventOf<"offer_made"> | undefined {
  if (seq === undefined) return undefined;
  return history.find(
    (event): event is StoredEventOf<"offer_made"> =>
      event.type === "offer_made" && event.seq === seq,
  );
}

/** A reason in a few words, for one row of the queue. */
export function summarizeReason(reason: Reason): string {
  switch (reason.kind) {
    case "assist":
      return "assist";
    case "as_is":
      return "submitted as is";
    case "missing":
      return `missing ${reason.fields.join(", ")}`;
    case "flag":
    case "blocker":
    case "revise":
      return `${reason.kind} ${reason.finding.checkId} at ${reason.finding.path.join(", ")}`;
    case "revised":
      return `revised against ${reason.findings.map((f) => f.checkId).join(", ")}`;
    case "judgment_failed":
      return "judgment failed";
    case "exhausted":
      return `exhausted after ${reason.blockedSubmits} of ${reason.limit} blocked submits`;
    case "spot_check":
      return `spot check, 1 in ${reason.every}`;
  }
}

/** A reason in full, for the run's own page. */
export function describeReason(reason: Reason): string {
  switch (reason.kind) {
    case "assist":
      return "assist: every run in this population waits for a person";
    case "as_is":
      return "submitted as is: the agent sent it without completing every field";
    case "missing":
      return `missing: ${reason.fields.join(", ")}`;
    case "flag":
    case "blocker":
    case "revise":
      return `${summarizeReason(reason)}: ${reason.finding.message}`;
    case "revised":
      return `revised: the agent revised against ${reason.findings
        .map((f) => `${f.checkId} at ${f.path.join(", ")}`)
        .join("; ")}, so a person sees what fired and what changed`;
    case "judgment_failed":
      return `judgment failed: ${reason.error}`;
    case "exhausted":
      return `exhausted: suspended after ${reason.blockedSubmits} blocked submits, the limit is ${reason.limit}`;
    case "spot_check":
      return `spot check: one in every ${reason.every} clean runs at auto still waits for a person`;
  }
}

type SourceOrigin =
  | { readonly kind: "lookup"; readonly lookup: string; readonly args: unknown }
  | { readonly kind: "supplied"; readonly by: Actor };

/** Every source the run recorded, by id: lookup results, and text supplied with an offer. */
function sourcesOf(history: readonly StoredEvent[]): Map<string, SourceOrigin> {
  const sources = new Map<string, SourceOrigin>();
  for (const event of history) {
    if (event.type === "lookup_called" && event.result.ok) {
      sources.set(event.result.sourceId, {
        kind: "lookup",
        lookup: event.lookup,
        args: event.args,
      });
    }
    if (event.type === "offer_made") {
      for (const supplied of event.supplied) {
        sources.set(supplied.sourceId, { kind: "supplied", by: event.by });
      }
    }
  }
  return sources;
}

function describeCitation(
  citation: { readonly source: string; readonly at?: string | undefined },
  sources: ReadonlyMap<string, SourceOrigin>,
): string {
  const at = citation.at === undefined ? "" : ` at ${citation.at}`;
  const origin = sources.get(citation.source);
  const what =
    origin === undefined
      ? "a source this run never recorded"
      : origin.kind === "lookup"
        ? `recorded by lookup ${origin.lookup} ${canonicalJson(origin.args)}`
        : `supplied by ${actorOf(origin.by)}`;
  return `${citation.source}${at} (${what})`;
}

function actorOf(actor: Actor): string {
  if (actor.kind === "agent") return "the agent";
  return actor.kind === "automated" ? `${actor.name} (automated)` : actor.name;
}

function contractOf(run: RunView): string {
  return `${run.contract.name}@${run.contract.version}`;
}
