/**
 * Whether an extracted value is the one its source holds: equal to the cited value, or, when the
 * cited value is text, written in it word for word. Whitespace runs collapse to one space on
 * both sides because sources wrap and indent text the value can't reproduce; case still counts,
 * since a changed capital can be a changed name.
 */
export function matchesCited(value: unknown, cited: unknown): boolean {
  if (deepEqual(value, cited)) return true;
  if (typeof cited !== "string") return false;
  if (typeof value !== "string" && typeof value !== "number") return false;
  return collapseWhitespace(cited).includes(collapseWhitespace(String(value)));
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

/**
 * Structural equality over the data a lookup result or a parsed value holds. A key whose value
 * is undefined counts as absent, as it would after a round trip through JSON, where sources are
 * stored.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b) || a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  const keys = (o: object) =>
    Object.keys(o).filter((k) => (o as Record<string, unknown>)[k] !== undefined);
  const aKeys = keys(a);
  const bKeys = new Set(keys(b));
  return (
    aKeys.length === bKeys.size &&
    aKeys.every(
      (k) =>
        bKeys.has(k) &&
        deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}
