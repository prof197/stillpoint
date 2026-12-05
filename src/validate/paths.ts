/** The field a dotted path starts at: `lines` for `lines.0.quantity`. */
export function fieldOf(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

/** Joins a field and a path inside its value, as Zod reports issue paths. */
export function joinPath(field: string, inside: readonly PropertyKey[]): string {
  return [field, ...inside.map(String)].join(".");
}

/** Whether `path` is `ancestor` itself or lies inside it: `items.0.task` is inside `items`. */
export function isAtOrInside(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}.`);
}

const INDEX = /^(?:0|[1-9]\d*)$/;

export function isIndex(segment: string): boolean {
  return INDEX.test(segment);
}

export type Resolved =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false };

/**
 * Follows a dotted path through objects and arrays. Only own properties count, so `at` can't
 * reach `constructor` or `length` and claim a value no source holds.
 */
export function resolvePath(content: unknown, path: string): Resolved {
  let value = content;
  for (const segment of path.split(".")) {
    if (Array.isArray(value)) {
      if (!isIndex(segment) || Number(segment) >= value.length) return { found: false };
      value = value[Number(segment)];
    } else if (value !== null && typeof value === "object" && Object.hasOwn(value, segment)) {
      value = (value as Record<string, unknown>)[segment];
    } else {
      return { found: false };
    }
  }
  return value === undefined ? { found: false } : { found: true, value };
}
