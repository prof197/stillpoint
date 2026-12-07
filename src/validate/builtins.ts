import {
  type AnyContract,
  BUILTIN_CHECKS,
  type Citation,
  type Citations,
  type FieldKind,
  type RecordedFinding,
  type Source,
} from "../contract/index.ts";
import { matchesCited } from "./match.ts";
import { fieldOf, isAtOrInside, isIndex, resolvePath } from "./paths.ts";

type Builtin = (typeof BUILTIN_CHECKS)[keyof typeof BUILTIN_CHECKS];

const finding = (check: Builtin, path: string, message: string): RecordedFinding => ({
  checkId: check.id,
  checkKind: "builtin",
  severity: check.severity,
  path: [path],
  message,
});

/**
 * The three built-in checks over the parsed values of the fields present, in their fixed order.
 * None of them stops the others or the contract checks: a bad citation and a wrong total are
 * both worth reporting in the same round.
 */
export function builtinChecks(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  citations: Citations,
  sources: readonly Source[],
): RecordedFinding[] {
  const byId = indexSources(sources);
  return [
    ...citesRecordedSource(contract, citations, byId),
    ...extractedMatchesSource(contract, values, citations, byId),
    ...derivedHasCitation(contract, values, citations),
  ];
}

export function citesRecordedSource(
  contract: AnyContract,
  citations: Citations,
  sources: ReadonlyMap<string, Source>,
): RecordedFinding[] {
  return orderedCitations(contract, citations).flatMap(({ path, citation }) => {
    const resolved = resolveCitation(citation, sources);
    return resolved.ok ? [] : [finding(BUILTIN_CHECKS.citesRecordedSource, path, resolved.problem)];
  });
}

export function extractedMatchesSource(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  citations: Citations,
  sources: ReadonlyMap<string, Source>,
): RecordedFinding[] {
  const check = BUILTIN_CHECKS.extractedMatchesSource;
  return leaves(contract, values, "extracted").flatMap(({ path, value }) => {
    // Blank text is found in every source, so it can't show it was copied from one.
    if (typeof value === "string" && value.trim() === "") {
      return [finding(check, path, "An extracted value can't be empty; copy it from the source")];
    }
    const cited = citationsAt(citations, path);
    if (cited.length === 0) {
      return [finding(check, path, "Cite the source this value is copied from")];
    }
    return cited.flatMap((citation) => {
      const resolved = resolveCitation(citation, sources);
      // A citation that names nothing is already a cites_recorded_source blocker.
      if (!resolved.ok) return [];
      const where = describeCitation(citation);
      if (resolved.source.kind === "supplied") {
        return [
          finding(
            check,
            path,
            `Cites ${where}, which the agent supplied; extracted values must come from recorded lookups or upstream runs`,
          ),
        ];
      }
      // Pointing at the field keeps a value from matching some other part of the record.
      if (citation.at === undefined && typeof resolved.source.content !== "string") {
        return [
          finding(
            check,
            path,
            `Cites all of ${where}; give "at", the path of the field this value is copied from`,
          ),
        ];
      }
      if (matchesCited(value, resolved.value)) return [];
      const problem =
        typeof resolved.value === "string"
          ? `Isn't written in ${where} as whole words; copy it exactly as it appears`
          : `Doesn't equal ${where}; copy the value exactly`;
      return [finding(check, path, problem)];
    });
  });
}

export function derivedHasCitation(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  citations: Citations,
): RecordedFinding[] {
  const cited = Object.keys(citations).filter((key) => citationsAt(citations, key).length > 0);
  return leaves(contract, values, "derived").flatMap(({ path }) =>
    cited.some((key) => isAtOrInside(path, key))
      ? []
      : [
          finding(
            BUILTIN_CHECKS.derivedHasCitation,
            path,
            "Cite the sources this value is written from",
          ),
        ],
  );
}

export function indexSources(sources: readonly Source[]): ReadonlyMap<string, Source> {
  const byId = new Map<string, Source>();
  // Source ids are unique in a well-formed run; if not, the first recording is the one cited.
  for (const source of sources) if (!byId.has(source.id)) byId.set(source.id, source);
  return byId;
}

interface Leaf {
  readonly path: string;
  readonly value: unknown;
}

/**
 * The values of one kind that built-ins judge one by one: each top-level field of that kind, and
 * each part of that kind in each item of a list field, at `field.index.part`. An optional part
 * left out has no value to copy or cite, so it's skipped.
 */
function leaves(
  contract: AnyContract,
  values: Readonly<Record<string, unknown>>,
  kind: FieldKind,
): Leaf[] {
  return Object.entries(contract.fields).flatMap(([name, field]): Leaf[] => {
    if (!Object.hasOwn(values, name)) return [];
    const value = values[name];
    if (field.kind !== "list") {
      return field.kind === kind && value !== undefined ? [{ path: name, value }] : [];
    }
    if (!Array.isArray(value)) return [];
    const parts = Object.entries(field.parts).filter(([, part]) => part.kind === kind);
    return value.flatMap((item: unknown, index) =>
      parts.flatMap(([part]) => {
        const resolved = resolvePath(item, part);
        return resolved.found ? [{ path: `${name}.${index}.${part}`, value: resolved.value }] : [];
      }),
    );
  });
}

type ResolvedCitation =
  | { readonly ok: true; readonly source: Source; readonly value: unknown }
  | { readonly ok: false; readonly problem: string };

function resolveCitation(
  citation: Citation,
  sources: ReadonlyMap<string, Source>,
): ResolvedCitation {
  const source = sources.get(citation.source);
  if (source === undefined) {
    return {
      ok: false,
      problem: `Cites source "${citation.source}", which this run hasn't recorded`,
    };
  }
  if (citation.at === undefined) return { ok: true, source, value: source.content };
  const resolved = resolvePath(source.content, citation.at);
  if (resolved.found) return { ok: true, source, value: resolved.value };
  const problem = `Cites "${citation.at}" in source "${citation.source}", which its content doesn't have`;
  // A path started at the wrapper a client shows around a lookup's result. It's still refused,
  // so a citation means one thing everywhere, but the finding says what was meant.
  const inside = citation.at.startsWith(RESULT_PREFIX)
    ? citation.at.slice(RESULT_PREFIX.length)
    : undefined;
  return inside !== undefined && inside !== "" && resolvePath(source.content, inside).found
    ? {
        ok: false,
        problem: `${problem}; paths start inside the lookup's result, so cite "${inside}"`,
      }
    : { ok: false, problem };
}

const RESULT_PREFIX = "result.";

function describeCitation(citation: Citation): string {
  return citation.at === undefined
    ? `source "${citation.source}"`
    : `"${citation.at}" in source "${citation.source}"`;
}

function citationsAt(citations: Citations, path: string): readonly Citation[] {
  return Object.hasOwn(citations, path) ? (citations[path] ?? []) : [];
}

/**
 * Every citation with the path it's filed under, in the order findings report fields: contract
 * order, list items by index, parts as declared. Clients serialize citations in any order, and
 * expected findings shouldn't depend on it.
 */
function orderedCitations(
  contract: AnyContract,
  citations: Citations,
): { readonly path: string; readonly citation: Citation }[] {
  const fields = Object.keys(contract.fields);
  const compare = (a: string, b: string): number => {
    const as = a.split(".");
    const bs = b.split(".");
    const byField = fields.indexOf(fieldOf(a)) - fields.indexOf(fieldOf(b));
    if (byField !== 0) return byField;
    const field = contract.fields[fieldOf(a)];
    const parts = field?.kind === "list" ? Object.keys(field.parts) : [];
    for (let i = 1; i < Math.min(as.length, bs.length); i++) {
      const x = as[i] ?? "";
      const y = bs[i] ?? "";
      if (x === y) continue;
      if (isIndex(x) && isIndex(y)) return Number(x) - Number(y);
      if (isIndex(x) !== isIndex(y)) return isIndex(x) ? -1 : 1;
      if (i === 2 && (parts.includes(x) || parts.includes(y))) {
        // Declared parts first, in declaration order; anything else after them.
        const rank = (s: string) => (parts.includes(s) ? parts.indexOf(s) : parts.length);
        if (rank(x) !== rank(y)) return rank(x) - rank(y);
      }
      return x < y ? -1 : 1;
    }
    return as.length - bs.length;
  };
  return Object.keys(citations)
    .sort(compare)
    .flatMap((path) => citationsAt(citations, path).map((citation) => ({ path, citation })));
}
