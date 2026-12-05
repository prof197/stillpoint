/**
 * What each command does once its arguments are parsed. The CLI is a thin layer: the handlers
 * call the review API, the server and the fingerprint, and the commands only parse. Values in
 * `field=value` are read as JSON when they parse as JSON, and as text otherwise.
 */
export interface Handlers {
  reviewList(args: { readonly db: string; readonly population?: string }): Promise<void>;
  reviewShow(args: { readonly db: string; readonly runId: string }): Promise<void>;
  approve(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly offer: number;
    readonly verdicts: readonly string[];
  }): Promise<void>;
  correct(args: {
    readonly db: string;
    readonly contracts: readonly string[];
    readonly runId: string;
    readonly by: string;
    readonly values: Readonly<Record<string, unknown>>;
    readonly notes: Readonly<Record<string, string>>;
    readonly cites: readonly string[];
    readonly verdicts: readonly string[];
    readonly override?: string;
  }): Promise<void>;
  reject(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly reason: string;
  }): Promise<void>;
  serve(args: {
    readonly modules: readonly string[];
    readonly db: string;
    readonly label?: string;
  }): Promise<void>;
  check(args: {
    readonly modules: readonly string[];
    readonly lock: string;
    readonly write: boolean;
    readonly rehash: boolean;
    readonly since?: string;
  }): Promise<void>;
}

/** Where a handler writes: one line at a time, results to `out` and problems to `err`. */
export interface Output {
  out(line: string): void;
  err(line: string): void;
}

/**
 * A command that ran and found problems: each is one line for the person to act on. The entry
 * point prints them and exits 1; any other error is a fault, printed by its message.
 */
export class CommandFailure extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "CommandFailure";
    this.problems = problems;
  }
}

/** Handlers for commands not built yet: each says so and fails. */
export const UNBUILT: Handlers = {
  reviewList: unbuilt("review list"),
  reviewShow: unbuilt("review show"),
  approve: unbuilt("approve"),
  correct: unbuilt("correct"),
  reject: unbuilt("reject"),
  serve: unbuilt("serve"),
  check: unbuilt("check"),
};

function unbuilt(command: string): () => Promise<void> {
  return () => Promise.reject(new Error(`stillpoint ${command} isn't built yet`));
}

/** `field=value` pairs into an object; the value is JSON if it parses, and text if not. */
export function parseAssignments(pairs: readonly string[], json: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Error(`Expected field=value, got "${pair}"`);
    const key = pair.slice(0, eq);
    const raw = pair.slice(eq + 1);
    if (Object.hasOwn(out, key)) throw new Error(`"${key}" is given twice`);
    out[key] = json ? parseJsonOrText(raw) : raw;
  }
  return out;
}

function parseJsonOrText(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
