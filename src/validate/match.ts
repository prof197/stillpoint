/**
 * Whether an extracted value is the one its source holds. A cited node that isn't text must
 * equal the value exactly. Cited text must contain the value as whole words or numbers: the
 * match can't start or end inside a word or a number, so "3" isn't found in "13 bolts", "Ann"
 * isn't found in "Annual" and "250" isn't found in "1,250". Nothing is normalized, case and
 * whitespace included: a looser match is a rule about the domain, and belongs in a named
 * contract check.
 */
export function matchesCited(value: unknown, cited: unknown): boolean {
  if (typeof cited !== "string") return deepEqual(value, cited);
  if (typeof value !== "string" && typeof value !== "number") return false;
  return containsWhole(cited, String(value));
}

/**
 * Whether `text` contains `needle` with neither end inside a word or a number. Letters, marks
 * and digits make up words; a "." or "," between two digits joins a number, so "12.5" ends
 * inside "12.50". An end of the needle that isn't itself part of a word or number, such as the
 * "$" of "$500.00", can sit next to anything.
 */
export function containsWhole(text: string, needle: string): boolean {
  if (needle === "") return false;
  const chars = Array.from(needle);
  const [first, second] = chars;
  const [beforeLast, last] = chars.slice(-2).length === 2 ? chars.slice(-2) : [undefined, first];
  let head = "";
  let tail = "";
  if (isWordChar(first)) head += `(?<!${WORD})`;
  if (isDigit(first)) head += String.raw`(?<!\p{Nd}[.,])`;
  if (isSeparator(first) && isDigit(second)) head += String.raw`(?<!\p{Nd})`;
  if (isWordChar(last)) tail += `(?!${WORD})`;
  if (isDigit(last)) tail += String.raw`(?![.,]\p{Nd})`;
  if (isSeparator(last) && isDigit(beforeLast)) tail += String.raw`(?!\p{Nd})`;
  return new RegExp(head + escapeRegExp(needle) + tail, "u").test(text);
}

const WORD = String.raw`[\p{L}\p{M}\p{N}]`;
const isWordChar = (c: string | undefined) => c !== undefined && /^[\p{L}\p{M}\p{N}]$/u.test(c);
const isDigit = (c: string | undefined) => c !== undefined && /^\p{Nd}$/u.test(c);
const isSeparator = (c: string | undefined) => c === "." || c === ",";

// RegExp.escape arrives in Node 24; this covers the syntax characters a "u" pattern allows.
const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);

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
