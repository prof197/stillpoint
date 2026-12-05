import { describe, expect, it } from "vitest";
import type { Draft } from "../ledger/index.ts";
import { EMPTY_DRAFT, mergeOffer } from "./merge.ts";

const cite = (source: string, at?: string) => [at === undefined ? { source } : { source, at }];

const draft: Draft = {
  values: { name: "Alpha Sample", items: [{ owner: "Alpha" }, { owner: "Bravo" }], total: 3000 },
  citations: {
    name: cite("gift", "donorName"),
    items: cite("transcript"),
    "items.0.owner": cite("attendees", "attendees.0"),
    "items.1.owner": cite("attendees", "attendees.1"),
    total: cite("ledger", "total"),
  },
};

describe("mergeOffer", () => {
  it("adds fields an offer sends to the draft", () => {
    expect(
      mergeOffer(EMPTY_DRAFT, { values: { total: 1 }, citations: { total: cite("a") } }),
    ).toEqual({ values: { total: 1 }, citations: { total: cite("a") } });
  });

  it("replaces a sent field and drops every citation at or under it", () => {
    const merged = mergeOffer(draft, { values: { items: [{ owner: "Charlie" }] }, citations: {} });
    expect(merged.values.items).toEqual([{ owner: "Charlie" }]);
    expect(Object.keys(merged.citations).sort()).toEqual(["name", "total"]);
  });

  it("takes the offer's citations for a field it replaces", () => {
    const merged = mergeOffer(draft, {
      values: { items: [{ owner: "Charlie" }] },
      citations: { "items.0.owner": cite("attendees", "attendees.2") },
    });
    expect(merged.citations).toEqual({
      name: draft.citations.name,
      total: draft.citations.total,
      "items.0.owner": cite("attendees", "attendees.2"),
    });
  });

  it("replaces a field's citations and keeps its value when only citations are sent", () => {
    const merged = mergeOffer(draft, { values: {}, citations: { total: cite("receipt") } });
    expect(merged.values).toEqual(draft.values);
    expect(merged.citations.total).toEqual(cite("receipt"));
    expect(merged.citations.name).toEqual(draft.citations.name);
  });

  it("leaves fields the offer doesn't touch, and doesn't change either input", () => {
    const before = structuredClone(draft);
    const sent: Draft = { values: { total: 4000 }, citations: {} };
    const merged = mergeOffer(draft, sent);
    expect(merged.values.name).toBe("Alpha Sample");
    expect(merged.citations["items.1.owner"]).toEqual(draft.citations["items.1.owner"]);
    expect(merged.citations.total).toBeUndefined();
    expect(draft).toEqual(before);
    expect(sent).toEqual({ values: { total: 4000 }, citations: {} });
  });

  it("doesn't take a field whose name starts like another's for it", () => {
    const merged = mergeOffer(
      { values: { item: 1, items: [] }, citations: { item: cite("a"), items: cite("b") } },
      { values: { item: 2 }, citations: {} },
    );
    expect(merged.citations).toEqual({ items: cite("b") });
  });
});
