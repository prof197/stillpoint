import {
  type AnyContract,
  type Source,
  type StoredEvent,
  type StoredEventOf,
  validate,
} from "stillpoint";
import { difference, messageOf, pathOf, sameItems } from "./diff.ts";

export type RecordedValidation = StoredEventOf<"offer_made">["validation"];

/** One agent offer the current checks judge differently from the validation it was given. */
export interface DriftedOffer {
  readonly contract: string;
  readonly runId: string;
  readonly offerSeq: number;
  readonly recorded: RecordedValidation;
  /** The offer's validation now, or why it can't be judged again. */
  readonly current: RecordedValidation | { readonly error: string };
}

/**
 * Every agent offer in one run judged again by the current contract, with the context the loop
 * gave it: the run's input and start, the sources from successful lookups recorded before it,
 * and the text supplied with every offer up to and including it. Cases are scored on one offer
 * each, the last before a review; drift covers the offers before it too, so a check change shows
 * here even where no case moves.
 */
export function offerDrift(contract: AnyContract, events: readonly StoredEvent[]): DriftedOffer[] {
  const [start] = events;
  if (start?.type !== "run_started") return [];
  const sources: Source[] = [];
  const drifted: DriftedOffer[] = [];
  for (const event of events) {
    if (event.type === "lookup_called" && event.result.ok) {
      sources.push({
        id: event.result.sourceId,
        kind: "lookup",
        lookup: event.lookup,
        args: event.args,
        content: event.result.content,
      });
    }
    if (event.type !== "offer_made") continue;
    for (const { sourceId, content } of event.supplied) {
      sources.push({ id: sourceId, kind: "supplied", content });
    }
    if (event.by.kind !== "agent") continue;
    const current = judgeOffer(contract, start, event, [...sources]);
    if ("error" in current || !sameValidation(event.validation, current)) {
      drifted.push({
        contract: start.contract.name,
        runId: start.runId,
        offerSeq: event.seq,
        recorded: event.validation,
        current,
      });
    }
  }
  return drifted;
}

function judgeOffer(
  contract: AnyContract,
  start: StoredEventOf<"run_started">,
  offer: StoredEventOf<"offer_made">,
  sources: readonly Source[],
): RecordedValidation | { readonly error: string } {
  try {
    const validation = validate(contract, offer.draft, {
      input: contract.input.parse(start.input),
      startedAt: start.at,
      sources,
    });
    return {
      outcome: validation.outcome,
      findings: validation.findings.map((finding) => ({ ...finding, path: [...finding.path] })),
      missing: [...validation.missing],
    };
  } catch (error) {
    return { error: messageOf(error) };
  }
}

/** Findings in any order, since the order checks run in is no part of what they found. */
function sameValidation(a: RecordedValidation, b: RecordedValidation): boolean {
  return (
    a.outcome === b.outcome && sameItems(a.findings, b.findings) && sameItems(a.missing, b.missing)
  );
}

/** What changed in one drifted offer, as lines for the report. */
export function describeDrift(offer: DriftedOffer): string[] {
  const head = `${offer.contract} ${offer.runId} offer ${offer.offerSeq}`;
  const { recorded, current } = offer;
  if ("error" in current) return [`${head}: can't be judged again: ${current.error}`];
  const finding = (f: RecordedValidation["findings"][number]) =>
    `${f.severity} ${f.checkId} at ${pathOf(f.path)}: ${f.message}`;
  return [
    `${head}: ${recorded.outcome} → ${current.outcome}`,
    ...difference(current.findings, recorded.findings).map((f) => `  + ${finding(f)}`),
    ...difference(recorded.findings, current.findings).map((f) => `  - ${finding(f)}`),
    ...difference(current.missing, recorded.missing).map((field) => `  + missing ${field}`),
    ...difference(recorded.missing, current.missing).map((field) => `  - missing ${field}`),
  ];
}
