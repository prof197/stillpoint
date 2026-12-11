/**
 * What each command does once its arguments are parsed. The CLI is a thin layer: the handlers
 * call the review API, the server and the fingerprint, and the commands only parse. Values in
 * `field=value` are read as JSON when they parse as JSON, and as text otherwise.
 */
export interface Handlers {
  reviewList(args: { readonly db: string; readonly population?: string }): Promise<void>;
  reviewShow(args: {
    readonly db: string;
    readonly runId: string;
    /** Modules exporting the run's contract, to show its judgment questions and their answers. */
    readonly contracts?: readonly string[];
  }): Promise<void>;
  approve(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly offer: number;
    readonly verdicts: readonly string[];
    /** Your answers to the judgment's questions, by question id: the agreement data. */
    readonly answers?: Readonly<Record<string, unknown>>;
    /** Modules exporting the run's contract, whose questions read the answers. */
    readonly contracts?: readonly string[];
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
    /** Your answers to the judgment's questions, by question id: the agreement data. */
    readonly answers?: Readonly<Record<string, unknown>>;
  }): Promise<void>;
  reject(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly reason: string;
  }): Promise<void>;
  /** Approves every undecided run in the run's chain, each on its own run. */
  approveRest(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
  }): Promise<void>;
  serve(args: {
    readonly modules: readonly string[];
    readonly db: string;
    readonly label?: string;
    /** The judgment answer cache: answers found there are used, and new ones are kept there. */
    readonly answers?: string;
    /**
     * Whether a request the cache lacks goes to the pinned model, with its key from the
     * environment. Off by default: a model call costs money, so a server makes none unasked,
     * and a miss sends the run to a person.
     */
    readonly liveJudgment?: boolean;
  }): Promise<void>;
  check(args: {
    readonly modules: readonly string[];
    readonly lock: string;
    readonly write: boolean;
    readonly rehash: boolean;
    readonly since?: string;
  }): Promise<void>;
  stats(args: {
    readonly db: string;
    /** Modules that export the contracts, so checks that never fired are listed too. */
    readonly contracts: readonly string[];
    readonly population?: string;
    readonly json: boolean;
    /** A judgment answer cache and blind label files, read beside the ledger's own answers. */
    readonly answers?: string;
    readonly labels?: readonly string[];
  }): Promise<void>;
  /** Writes every labeled case to its contract's cases folder, keeping each filing. */
  evalsExport(args: { readonly db: string; readonly contracts: readonly string[] }): Promise<void>;
  /** Lists the corrections waiting to be filed. */
  evalsBacklog(args: { readonly contracts: readonly string[] }): Promise<void>;
  /** Files one waiting correction, named `<run id>.<review seq>`. */
  evalsFile(args: {
    readonly contracts: readonly string[];
    readonly caseId: string;
    readonly as: "check_eval" | "agent_eval" | "cant_check";
    readonly by: string;
    readonly check?: string;
    readonly fields: readonly string[];
    readonly note?: string;
  }): Promise<void>;
  /** Prints a population's promotion case, with the hash a decision names. */
  promoteShow(args: {
    readonly db: string;
    readonly contracts: readonly string[];
    readonly population: string;
    readonly json: boolean;
    /** A judgment answer cache and blind label files, read beside the ledger's own answers. */
    readonly answers?: string;
    readonly labels?: readonly string[];
  }): Promise<void>;
  /** Records a person's promote, keep or demote, on the case they read. */
  decide(args: {
    readonly db: string;
    readonly contracts: readonly string[];
    readonly population: string;
    readonly action: "promote" | "keep" | "demote";
    readonly by: string;
    readonly reason: string;
    readonly caseHash: string;
    /** A judgment answer cache and blind label files, read beside the ledger's own answers. */
    readonly answers?: string;
    readonly labels?: readonly string[];
  }): Promise<void>;
  /** Records a person's approval of one act on the exact payload in a file. */
  actApprove(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly act: string;
    /** Modules exporting the act, whose schema parses and hashes the payload. */
    readonly acts: readonly string[];
    readonly payload: string;
    readonly inputs: readonly string[];
  }): Promise<void>;
  /** Lists a run's act approvals and the attempt each let through. */
  actShow(args: { readonly db: string; readonly runId: string }): Promise<void>;
  /**
   * Replays a population's captured cases through its fulfiller under the population's contract
   * version, and records them under its replay population, or with `dryRun` only works them out.
   */
  replay(args: {
    readonly db: string;
    /**
     * The live population whose fulfiller replays; when absent, the one the fulfiller module's
     * fulfiller makes with the latest version the contract modules export.
     */
    readonly population?: string;
    /** The module exporting the fulfiller, whose identity must be the population's. */
    readonly fulfiller: string;
    readonly contracts: readonly string[];
    /** The judgment answer cache replay reads, and with `live` adds to. */
    readonly answers?: string;
    readonly dryRun: boolean;
    /** Whether requests no recorded answer covers go to the pinned model, within `maxUsd`. */
    readonly live: boolean;
    readonly maxUsd?: number;
    readonly label?: string;
    /** The person running it; the automated replay when absent. */
    readonly by?: string;
  }): Promise<void>;
  /** Lists the replays whose new fields wait for a person. */
  replayWaiting(args: { readonly db: string; readonly population?: string }): Promise<void>;
  /** Records a person's judgment of a replay's new fields. */
  replayJudge(args: {
    readonly db: string;
    readonly runId: string;
    readonly by: string;
    readonly right: readonly string[];
    readonly wrong: readonly string[];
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
  approveRest: unbuilt("approve-rest"),
  serve: unbuilt("serve"),
  check: unbuilt("check"),
  stats: unbuilt("stats"),
  evalsExport: unbuilt("evals export"),
  evalsBacklog: unbuilt("evals backlog"),
  evalsFile: unbuilt("evals file"),
  promoteShow: unbuilt("promote show"),
  decide: unbuilt("promote, keep and demote"),
  actApprove: unbuilt("act approve"),
  actShow: unbuilt("act show"),
  replay: unbuilt("replay"),
  replayWaiting: unbuilt("replay waiting"),
  replayJudge: unbuilt("replay judge"),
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
