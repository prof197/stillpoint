/** The field a dotted path starts at: `lines` for `lines.0.quantity`. */
export function fieldOf(path: string): string {
  const dot = path.indexOf(".");
  return dot === -1 ? path : path.slice(0, dot);
}

/** Joins a field and a path inside its value, as Zod reports issue paths. */
export function joinPath(field: string, inside: readonly PropertyKey[]): string {
  return [field, ...inside.map(String)].join(".");
}
