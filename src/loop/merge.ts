import type { Draft } from "../ledger/index.ts";

/**
 * Adds one offer to a run's draft. Offers add up field by field: a field the offer sends
 * replaces the draft's, a list field as a whole. Citations travel with their value, so
 * replacing a value drops every citation at or under its path, and the offer's own citations
 * for it take their place. An offer that sends citations for a field but no value replaces that
 * field's citations and keeps its value.
 */
export function mergeOffer(draft: Draft, sent: Draft): Draft {
  const replaced = new Set([
    ...Object.keys(sent.values),
    ...Object.keys(sent.citations).map(fieldOf),
  ]);
  const citations: Record<string, Draft["citations"][string]> = {};
  for (const [path, list] of Object.entries(draft.citations)) {
    if (!replaced.has(fieldOf(path))) citations[path] = [...list];
  }
  for (const [path, list] of Object.entries(sent.citations)) citations[path] = [...list];
  return { values: { ...draft.values, ...sent.values }, citations };
}

/** The empty draft a run starts with. */
export const EMPTY_DRAFT: Draft = { values: {}, citations: {} };

function fieldOf(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}
