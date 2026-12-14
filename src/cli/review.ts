import {
  type AnyContract,
  answerDefinitions,
  canonicalJson,
  describeAnswer,
} from "../contract/index.ts";
import type { Actor, Reason, StoredEvent, StoredEventOf, StoredFinding } from "../ledger/index.ts";
import type { ReviewApi, RunDetail, RunView } from "../loop/index.ts";

/**
 * Opens the review API over a ledger file. The CLI takes it as a factory so it stays a thin
 * layer over the documented API, and so tests drive the handlers with a fake.
 */
/**
 * Opens the review API over the ledger at `db`. Only a correction needs the run's contract, to
 * judge the person's values by the rules the run started under; the other decisions read the
 * ledger alone.
 */
export type OpenReview = (
  db: string,
  contracts: readonly AnyContract[],
) => ReviewApi | Promise<ReviewApi>;

/**
 * The note after an approval or correction that gave no answers on a judged run waiting at
 * assist, read from the run as it waited. Every run at assist reaches a person anyway, so that
 * review is when the judgment's agreement with people costs least to measure, and a review
 * without answers measures none of it. A note, never a refusal: a reviewer who can't judge a
 * question shouldn't be made to guess. The questions come from the run's own version when the
 * contracts are given, and otherwise from the model's recorded answers, which name them.
 */
export function unansweredNote(
  detail: RunDetail,
  contracts: readonly AnyContract[],
  action: "approve" | "correct",
): string[] {
  const { view, history } = detail;
  if (!view.reasons.some((reason) => reason.kind === "assist")) return [];
  const contract = contracts.find(
    (each) => each.name === view.contract.name && each.version === view.contract.version,
  );
  const answered = history.findLast(
    (event): event is StoredEventOf<"judged"> => event.type === "judged" && event.result.ok,
  );
  const judged = history.some((event) => event.type === "judged");
  if (contract?.judgment === undefined && !judged) return [];
  const questions =
    contract?.judgment !== undefined
      ? Object.keys(contract.judgment.questions)
      : answered?.result.ok === true
        ? Object.keys(answered.result.answers)
        : [];
  const flags = (questions.length > 0 ? questions : ["<question>"])
    .map((question) => `--answer ${question}=<value>`)
    .join(" ");
  // approve reads answers only with the run's contract; correct already names it.
  const contractsFlag = action === "approve" ? " --contracts <modules...>" : "";
  return [
    `Note: this review gave no answers, so it doesn't measure the judgment's agreement with people; at assist, add ${flags}${contractsFlag}.`,
  ];
}

/** The queue, grouped by population in the order each first waits, oldest run first. */
export function formatWaiting(runs: readonly RunView[]): string[] {
  if (runs.length === 0) return ["No runs are waiting for review."];
  const idWidth = Math.max(...runs.map((run) => run.runId.length));
  const contractWidth = Math.max(...runs.map((run) => contractOf(run).length));
  const byPopulation = Map.groupBy(runs, (run) => run.population);
  const lines = [`${runs.length} ${runs.length === 1 ? "run waits" : "runs wait"} for review.`];
  for (const [population, waiting] of byPopulation) {
    lines.push("", population);
    for (const run of waiting) {
      const why = run.reasons.map(summarizeReason).join("; ") || "no reason recorded";
      lines.push(
        `  ${run.runId.padEnd(idWidth)}  ${contractOf(run).padEnd(contractWidth)}  ${why}`,
      );
    }
  }
  // Each chain once, with what it waits on: runs in a chain settle only together.
  const chains = new Map<string, RunView>();
  for (const run of runs) {
    const key = run.chain?.join(" ");
    if (key !== undefined && !chains.has(key)) chains.set(key, run);
  }
  if (chains.size > 0) lines.push("", "Chains, each reviewed together and settled together");
  for (const run of chains.values()) {
    lines.push(`  ${run.chain?.join(", ")}`);
    for (const wait of run.chainWaits ?? []) lines.push(`    ${wait.message}`);
  }
  return lines;
}

/**
 * One run as a person decides it: the values of its latest offer and the source behind each,
 * that offer's findings, the reasons it waits, and the offer seq an approval names. Given the
 * contracts, it also shows each judgment question of the run's own version and what its answers
 * mean, which the ledger doesn't hold: a person answering one needs its levels in front of them.
 */
export function formatRun(detail: RunDetail, contracts?: readonly AnyContract[]): string[] {
  const { view, draft, offerSeq, history } = detail;
  const lines = [
    `${view.runId}  ${contractOf(view)}  ${view.status}`,
    `population  ${view.population}`,
  ];
  const offer = offerAt(history, offerSeq);
  const offerNo = offerNumber(history, offerSeq) ?? offerSeq;

  lines.push("");
  if (draft === undefined || offerSeq === undefined) {
    lines.push("No offer yet.");
  } else {
    lines.push(
      `Values (offer ${offerNo}${offer === undefined ? "" : `, by ${actorOf(offer.by)}`})`,
    );
    const sources = sourcesOf(history);
    const paths = Object.keys(draft.citations).sort();
    const shown = new Set<string>();
    for (const [field, value] of Object.entries(draft.values)) {
      lines.push(`  ${field}  ${JSON.stringify(value)}`);
      const under = paths.filter((path) => path === field || path.startsWith(`${field}.`));
      if (under.length === 0) lines.push("    no citation");
      for (const path of under) {
        shown.add(path);
        const label = path === field ? "from" : `${path} from`;
        for (const citation of draft.citations[path] ?? []) {
          lines.push(`    ${label} ${describeCitation(citation, sources)}`);
        }
      }
    }
    const others = paths.filter((path) => !shown.has(path));
    for (const path of others) {
      for (const citation of draft.citations[path] ?? []) {
        lines.push(`  ${path} (no value) from ${describeCitation(citation, sources)}`);
      }
    }
  }

  if (offer !== undefined) {
    lines.push("", "Findings");
    const findings = findingsOn(history, offer.seq);
    const { missing } = validationOf(history, offer);
    if (findings.length === 0) lines.push("  none");
    for (const finding of findings) lines.push(`  ${describeFinding(finding)}`);
    if (missing.length > 0) lines.push(`  missing  ${missing.join(", ")}`);
  }

  const judged = history.filter(
    (event): event is StoredEventOf<"judged"> => event.type === "judged",
  );
  const contract = contracts?.find(
    (each) => each.name === view.contract.name && each.version === view.contract.version,
  );
  const questions = Object.keys(contract?.judgment?.questions ?? {});
  const judges = judged.length > 0 || questions.length > 0;
  if (judges) {
    // What the model was asked and what it cost, but never its answers: a reviewer who gives
    // their own with --answer should give them unswayed, or agreement measures nothing.
    lines.push("", "Judgment");
    for (const event of judged) lines.push(`  ${describeJudged(event, history)}`);
    lines.push(...formatQuestions(view, contracts, contract));
  }

  if (offer !== undefined) lines.push(...formatRevisions(history, offer));

  lines.push("", "Reasons");
  if (view.reasons.length === 0) lines.push("  none recorded");
  for (const reason of view.reasons) lines.push(`  ${describeReason(reason)}`);

  lines.push(...formatChain(view));

  const refilled = view.reasons.some((reason) => reason.kind === "refilled");
  if (view.status === "review" && offerSeq !== undefined) {
    lines.push(
      "",
      `To approve offer ${offerNo}: stillpoint approve ${view.runId} --by <name> --offer ${offerNo}`,
    );
    if (judges) {
      // approve reads answers by the questions' own schemas, so it refuses them without the
      // run's contract: the line says so rather than leave the person to find out.
      const answers = (questions.length > 0 ? questions : ["<question>"])
        .map((question) => `--answer ${question}=<value>`)
        .join(" ");
      lines.push(
        `To approve it with your own judgment: stillpoint approve ${view.runId} --by <name> --offer ${offerNo} ${answers} --contracts <modules...>`,
      );
    }
  } else if (refilled) {
    // The stale draft can't be approved; correcting it is the one way not to wait for the agent.
    lines.push(
      "",
      `To correct it in its agent's place: stillpoint correct ${view.runId} <field=value...> --by <name> --contracts <modules...>`,
    );
  }
  if (view.chainWaits?.some((wait) => wait.on === "decision")) {
    lines.push(
      `To approve every clean run in the chain still undecided, once you've read each: stillpoint approve-rest ${view.runId} --by <name>`,
    );
  }
  return lines;
}

/**
 * Each judgment question of the run's own version: what it asks, what the answer rests on, and
 * what each answer means. Another version's questions would be the wrong ones to answer, so a
 * run whose version no module exports gets a line saying so instead.
 */
function formatQuestions(
  view: RunView,
  contracts: readonly AnyContract[] | undefined,
  contract: AnyContract | undefined,
): string[] {
  if (contracts === undefined) {
    return [
      "  Pass --contracts with the run's contract to see each question and how to answer it.",
    ];
  }
  if (contract === undefined) {
    return [`  No module given exports ${contractOf(view)}, so its questions aren't shown.`];
  }
  const lines: string[] = [];
  for (const [id, question] of Object.entries(contract.judgment?.questions ?? {})) {
    lines.push(`  ${id}  ${question.ask} (${describeAnswer(question.answer)})`);
    if (question.criteria !== undefined) lines.push(`    criteria  ${question.criteria}`);
    for (const [answer, meaning] of Object.entries(answerDefinitions(question.answer) ?? {})) {
      lines.push(`    ${answer}  ${meaning}`);
    }
  }
  return lines;
}

/**
 * A run's chain: the runs reviewed and settled with it, and what the chain still waits on. A
 * refilled run's line says it's back with its agent, so nobody waits on a person who can't act.
 */
function formatChain(view: RunView): string[] {
  if (view.chain === undefined) return [];
  const lines = [
    "",
    "Chain",
    `  ${view.chain.join(", ")}: reviewed together, and settled together in one step`,
  ];
  if (view.chainWaits === undefined) {
    if (view.status !== "settled") lines.push("  nothing else holds it");
    return lines;
  }
  lines.push("  waits on:");
  for (const wait of view.chainWaits) lines.push(`    ${wait.message}`);
  return lines;
}

/**
 * Every finding a person saw on an offer: its validation's, then the judgment's from the latest
 * submit that judged it, which the submit records rather than the offer.
 */
export function findingsOn(
  history: readonly StoredEvent[],
  offerSeq: number | undefined,
): StoredFinding[] {
  const offer = offerAt(history, offerSeq);
  if (offer === undefined) return [];
  const validation = validationOf(history, offer);
  const judged = history.findLast(
    (event): event is StoredEventOf<"submitted"> =>
      event.type === "submitted" && event.offerSeq === offer.seq && event.judgment !== undefined,
  );
  return [...validation.findings, ...(judged?.judgment?.findings ?? [])];
}

/**
 * An offer's validation as it stands: as judged when offered, or as judged again when a refill
 * after it filled the run's input again, which is what a review of it now goes by.
 */
function validationOf(history: readonly StoredEvent[], offer: StoredEventOf<"offer_made">) {
  const refill = history.findLast(
    (event): event is StoredEventOf<"upstream_changed"> => event.type === "upstream_changed",
  );
  return refill !== undefined &&
    refill.seq > offer.seq &&
    refill.revalidated?.offerSeq === offer.seq
    ? refill.revalidated.validation
    : offer.validation;
}

function describeFinding(finding: StoredFinding): string {
  const questions = finding.questions === undefined ? "" : ` (on ${finding.questions.join(", ")})`;
  const revise = finding.revise === true ? " [the agent may revise]" : "";
  return `${finding.severity}  ${finding.checkId}${questions}  ${finding.path.join(", ")}  ${finding.message}${revise}`;
}

function describeJudged(event: StoredEventOf<"judged">, history: readonly StoredEvent[]): string {
  const cost = `$${event.costUsd.toFixed(4)}`;
  const what = event.result.ok
    ? `answered${event.result.cached ? " from the cache" : ""}, ${cost}`
    : `failed, ${cost}: ${event.result.error}`;
  return `offer ${offerNumber(history, event.offerSeq) ?? event.offerSeq}  ${event.by.name}  ${what}`;
}

/**
 * What the agent was sent back to revise and what it changed: for each submit that gave revise
 * reasons, its flags, then each field whose value differs between the offer that submit judged
 * and the offer under review. A run that revised settles only through a person, and this is
 * what they're there to look at.
 */
function formatRevisions(
  history: readonly StoredEvent[],
  offer: StoredEventOf<"offer_made">,
): string[] {
  const lines: string[] = [];
  for (const submitted of history) {
    if (submitted.type !== "submitted") continue;
    const revised = submitted.reasons.filter(
      (reason): reason is Extract<Reason, { kind: "revise" }> => reason.kind === "revise",
    );
    if (revised.length === 0) continue;
    if (lines.length === 0) lines.push("", "Revised");
    const before = offerAt(history, submitted.offerSeq);
    lines.push(
      `  sent back at offer ${offerNumber(history, submitted.offerSeq) ?? submitted.offerSeq ?? "none"}`,
    );
    for (const { finding } of revised) lines.push(`    ${describeFinding(finding)}`);
    const changes = before === undefined ? [] : changedValues(before, offer);
    const after = offerNumber(history, offer.seq) ?? offer.seq;
    if (changes.length === 0) lines.push(`    nothing changed by offer ${after}`);
    else lines.push(`    changed by offer ${after}:`);
    for (const change of changes) lines.push(`      ${change}`);
  }
  return lines;
}

function changedValues(
  before: StoredEventOf<"offer_made">,
  after: StoredEventOf<"offer_made">,
): string[] {
  const shown = (values: Readonly<Record<string, unknown>>, field: string) =>
    Object.hasOwn(values, field) ? canonicalJson(values[field]) : "(no value)";
  const fields = [
    ...new Set([...Object.keys(before.draft.values), ...Object.keys(after.draft.values)]),
  ];
  return fields.flatMap((field) => {
    const was = shown(before.draft.values, field);
    const now = shown(after.draft.values, field);
    return was === now ? [] : [`${field}  ${was} -> ${now}`];
  });
}

/** The offer event a seq names: the offer an approval covers. */
/**
 * An offer's number within its run, counted from 1 among its offers, which is what a person
 * reads and types; the ledger numbers every event of the run, so its seq skips the lookups.
 */
export function offerNumber(
  history: readonly StoredEvent[],
  seq: number | undefined,
): number | undefined {
  if (seq === undefined) return undefined;
  const offers = history.filter((event) => event.type === "offer_made");
  const index = offers.findIndex((event) => event.seq === seq);
  return index < 0 ? undefined : index + 1;
}

/** The seq of the run's offer with that number, counted from 1 among its offers. */
export function offerSeqOf(history: readonly StoredEvent[], number: number): number | undefined {
  return history.filter((event) => event.type === "offer_made")[number - 1]?.seq;
}

export function offerAt(
  history: readonly StoredEvent[],
  seq: number | undefined,
): StoredEventOf<"offer_made"> | undefined {
  if (seq === undefined) return undefined;
  return history.find(
    (event): event is StoredEventOf<"offer_made"> =>
      event.type === "offer_made" && event.seq === seq,
  );
}

/** A reason in a few words, for one row of the queue. */
export function summarizeReason(reason: Reason): string {
  switch (reason.kind) {
    case "assist":
      return "assist";
    case "as_is":
      return "submitted as is";
    case "missing":
      return `missing ${reason.fields.join(", ")}`;
    case "flag":
    case "blocker":
    case "revise":
      return `${reason.kind} ${reason.finding.checkId} at ${reason.finding.path.join(", ")}`;
    case "revised":
      return `revised against ${reason.findings.map((f) => f.checkId).join(", ")}`;
    case "judgment_failed":
      return "judgment failed";
    case "exhausted":
      return `exhausted after ${reason.blockedSubmits} of ${reason.limit} blocked submits`;
    case "spot_check":
      return `spot check, 1 in ${reason.every}`;
    case "chain":
      return `chained to ${reason.runs.join(", ")}`;
    case "refilled":
      return `back with its agent: ${reason.fields.join(", ")} corrected in ${reason.runs.join(", ")}`;
  }
}

/** A reason in full, for the run's own page. */
export function describeReason(reason: Reason): string {
  switch (reason.kind) {
    case "assist":
      return "assist: every run in this population waits for a person";
    case "as_is":
      return "submitted as is: the agent sent it without completing every field";
    case "missing":
      return `missing: ${reason.fields.join(", ")}`;
    case "flag":
    case "blocker":
    case "revise":
      return `${summarizeReason(reason)}: ${reason.finding.message}`;
    case "revised":
      return `revised: the agent revised against ${reason.findings
        .map((f) => `${f.checkId} at ${f.path.join(", ")}`)
        .join("; ")}, so a person sees what fired and what changed`;
    case "judgment_failed":
      return `judgment failed: ${reason.error}`;
    case "exhausted":
      return `exhausted: suspended after ${reason.blockedSubmits} blocked submits, the limit is ${reason.limit}`;
    case "spot_check":
      return `spot check: one in every ${reason.every} clean runs at auto still waits for a person`;
    case "chain":
      return `chain: linked to ${reason.runs.join(", ")}, not ready to settle, so the runs are reviewed together and settle together`;
    case "refilled":
      return `refilled: a person corrected ${reason.fields.join(", ")} in upstream ${reason.runs.join(", ")}, which this run's input reads, so its draft is stale; it went back to its agent for a new offer and its chain waits for that submit, unless you correct it directly`;
  }
}

type SourceOrigin =
  | { readonly kind: "lookup"; readonly lookup: string; readonly args: unknown }
  | { readonly kind: "upstream"; readonly dependency: string; readonly runId: string }
  | { readonly kind: "supplied"; readonly by: Actor };

/**
 * Every source the run recorded, by id: upstream runs' values, lookup results, and text supplied
 * with an offer. An upstream source refilled after a correction names the run it still comes from.
 */
function sourcesOf(history: readonly StoredEvent[]): Map<string, SourceOrigin> {
  const sources = new Map<string, SourceOrigin>();
  for (const event of history) {
    const links =
      event.type === "run_started"
        ? (event.upstream ?? [])
        : event.type === "upstream_changed"
          ? event.upstream
          : [];
    for (const { sourceId, dependency, runId } of links) {
      sources.set(sourceId, { kind: "upstream", dependency, runId });
    }
    if (event.type === "lookup_called" && event.result.ok) {
      sources.set(event.result.sourceId, {
        kind: "lookup",
        lookup: event.lookup,
        args: event.args,
      });
    }
    if (event.type === "offer_made") {
      for (const supplied of event.supplied) {
        sources.set(supplied.sourceId, { kind: "supplied", by: event.by });
      }
    }
  }
  return sources;
}

function describeCitation(
  citation: { readonly source: string; readonly at?: string | undefined },
  sources: ReadonlyMap<string, SourceOrigin>,
): string {
  const at = citation.at === undefined ? "" : ` at ${citation.at}`;
  const origin = sources.get(citation.source);
  const what =
    origin === undefined
      ? "a source this run never recorded"
      : origin.kind === "lookup"
        ? `recorded by lookup ${origin.lookup} ${canonicalJson(origin.args)}`
        : origin.kind === "upstream"
          ? `from upstream run ${origin.runId}, for ${origin.dependency}`
          : `supplied by ${actorOf(origin.by)}`;
  return `${citation.source}${at} (${what})`;
}

function actorOf(actor: Actor): string {
  if (actor.kind === "agent") return "the agent";
  return actor.kind === "automated" ? `${actor.name} (automated)` : actor.name;
}

function contractOf(run: RunView): string {
  return `${run.contract.name}@${run.contract.version}`;
}
