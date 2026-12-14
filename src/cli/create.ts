import type { z } from "zod";
import type { AnyContract } from "../contract/index.ts";
import type { LiveJudgmentOptions } from "../judgment/index.ts";
import type { Ledger } from "../ledger/index.ts";
import type { correctInputSchema, ReviewApi, ReviewResult } from "../loop/index.ts";
import { actHandlers } from "./acts.ts";
import { caseHandlers } from "./case.ts";
import { type ImportModule, importFromPath, runCheck } from "./check.ts";
import { parseCites } from "./citations.ts";
import { loadContracts, loadContractVersions } from "./contracts.ts";
import { evalsHandlers } from "./evals.ts";
import { CommandFailure, type Handlers, type Output, UNBUILT } from "./handlers.ts";
import { replayHandlers } from "./replay.ts";
import {
  findingsOn,
  formatRun,
  formatWaiting,
  type OpenReview,
  offerSeqOf,
  unansweredNote,
} from "./review.ts";
import type { ReadAtRevision } from "./revision.ts";
import { rungHandlers } from "./rungs.ts";
import { statsHandlers } from "./stats.ts";
import { resolveVerdicts } from "./verdicts.ts";

export interface HandlerOptions {
  readonly openReview: OpenReview;
  /** Serves the contracts' tools, recording runs in the ledger at `db`, until stdin closes. */
  readonly serve?: (options: {
    readonly db: string;
    readonly contracts: readonly AnyContract[];
    readonly label?: string;
    /** The judgment answer cache, and whether a miss may call the pinned model. */
    readonly answers?: string;
    readonly liveJudgment?: boolean;
  }) => Promise<void>;
  /** Opens the ledger at `db` to read, for the commands that read it whole. */
  readonly openLedger?: (db: string) => Promise<Ledger>;
  /** The instant, ISO 8601, for what reads the clock: stats work out abandonment against it. */
  readonly now?: () => string;
  readonly output: Output;
  /** How check loads a module it's given; tests pass modules built in memory. */
  readonly importModule?: ImportModule;
  /** How check --since reads the lockfile at a revision; tests pass one without git. */
  readonly readAtRevision?: ReadAtRevision;
  /** How `replay --live` reaches the pinned model; tests pass a fake provider. */
  readonly live?: LiveJudgmentOptions;
}

/** The handlers the `stillpoint` command runs, over the review API that `openReview` opens. */
export function createHandlers(options: HandlerOptions): Handlers {
  const { openReview, serve, output, importModule = importFromPath, readAtRevision } = options;
  const print = (lines: readonly string[]) => {
    for (const line of lines) output.out(line);
  };

  return {
    ...UNBUILT,
    ...statsHandlers(options),
    ...evalsHandlers(options),
    ...caseHandlers(options),
    ...rungHandlers(options),
    ...actHandlers(options),
    ...replayHandlers(options),

    async reviewList({ db, population }) {
      const review = await openReview(db, []);
      print(formatWaiting(await review.waiting(population === undefined ? {} : { population })));
    },

    async reviewShow({ db, runId, contracts }) {
      // Every version the modules export: the run is shown with its own version's questions,
      // which may be a frozen one.
      const loaded =
        contracts === undefined ? undefined : await loadContractVersions(contracts, importModule);
      const review = await openReview(db, []);
      print(formatRun(await review.show(runId), loaded));
    },

    async approve({ db, runId, by, offer, verdicts, answers, contracts = [] }) {
      // Answers are read by the questions' own schemas, so the loop needs the run's contract.
      if (Object.keys(answers ?? {}).length > 0 && contracts.length === 0) {
        throw new CommandFailure([
          "--answer needs --contracts: the modules that export the run's contract, whose questions read your answers",
        ]);
      }
      const loaded = contracts.length === 0 ? [] : await loadContracts(contracts, importModule);
      const review = await openReview(db, loaded);
      // People number offers within the run, as review show prints them; the ledger names an
      // offer by its event's seq.
      const waiting = await review.show(runId);
      const offers = waiting.history.filter((event) => event.type === "offer_made");
      const offerSeq = offerSeqOf(offers, offer);
      if (offerSeq === undefined) {
        throw new CommandFailure([
          offers.length === 0
            ? `${runId} has no offer to approve`
            : `${runId} has ${offers.length === 1 ? "one offer" : `${offers.length} offers`}: --offer is ${offers.length === 1 ? "1" : `1 to ${offers.length}`}, as review show numbers them`,
        ]);
      }
      const result = await review.approve(runId, {
        by,
        offerSeq,
        // Verdicts are on the flags of the offer approved, which is the one the person saw.
        verdicts: await verdictsOn(review, runId, offerSeq, verdicts),
        ...answersOf(answers),
      });
      print(reportReview(runId, by, result, "approve"));
      if (Object.keys(answers ?? {}).length === 0)
        print(unansweredNote(waiting, loaded, "approve"));
    },

    async correct({ db, contracts, runId, by, values, notes, cites, verdicts, override, answers }) {
      const unchanged = Object.keys(notes).filter((field) => !Object.hasOwn(values, field));
      if (unchanged.length > 0) {
        throw new CommandFailure(
          unchanged.map((field) => `--note ${field}: ${field} isn't one of the fields corrected`),
        );
      }
      const citations = parseCites(cites);
      const loaded = await loadContracts(contracts, importModule);
      const review = await openReview(db, loaded);
      // The run as it waited, for the note on a judged run at assist; read only when it could
      // apply, since a run whose contract has no judgment needs no note.
      const unanswered = Object.keys(answers ?? {}).length === 0;
      const waiting =
        unanswered && loaded.some((contract) => contract.judgment !== undefined)
          ? await review.show(runId)
          : undefined;
      const result = await review.correct(runId, {
        by,
        // The handler parses values as JSON or text, so each is JSON; the API parses them again.
        values: values as z.input<typeof correctInputSchema>["values"],
        notes: { ...notes },
        ...(Object.keys(citations).length === 0 ? {} : { citations }),
        // A correction clears the flags on the offer it replaces: the run's latest.
        verdicts: await verdictsOn(review, runId, undefined, verdicts),
        ...(override === undefined ? {} : { override: { reason: override } }),
        ...answersOf(answers),
      });
      print(reportReview(runId, by, result, "correct"));
      if (waiting !== undefined) print(unansweredNote(waiting, loaded, "correct"));
    },

    async reject({ db, runId, by, reason }) {
      const review = await openReview(db, []);
      print(reportReview(runId, by, await review.reject(runId, { by, reason }), "reject"));
    },

    async approveRest({ db, runId, by }) {
      const review = await openReview(db, []);
      const result = await review.approveRest(runId, { by });
      const approved = result.approved ?? [];
      const lines = [
        approved.length === 0
          ? "Approved no run."
          : `Approved ${approved.join(", ")} by ${by}, each on its own run.`,
      ];
      if (result.status === "settled") lines.push(`${runId} settled with its chain.`);
      else if (result.undecided !== undefined) {
        lines.push(
          "Left for a decision, one run at a time:",
          ...result.undecided.map(({ runId: id, reason }) => `  ${id} ${reason}`),
        );
      } else lines.push(...chainWaitLines(runId, result));
      print(lines);
    },

    async serve({ modules, db, label, answers, liveJudgment }) {
      if (serve === undefined) throw new CommandFailure(["stillpoint serve isn't available here"]);
      const contracts = await loadContracts(modules, importModule);
      await serve({
        db,
        contracts,
        ...(label === undefined ? {} : { label }),
        ...(answers === undefined ? {} : { answers }),
        ...(liveJudgment === undefined ? {} : { liveJudgment }),
      });
    },

    async check({ modules, lock, write, rehash, since }) {
      const { problems, notes, checked } = await runCheck({
        modules,
        lock,
        write,
        rehash,
        importModule,
        ...(since === undefined ? {} : { since }),
        ...(readAtRevision === undefined ? {} : { readAtRevision }),
      });
      print(notes);
      if (problems.length > 0) throw new CommandFailure(problems);
      const count = (kind: string) => {
        const n = checked.filter((entry) => entry.kind === kind).length;
        return `${n} ${kind}${n === 1 ? "" : "s"}`;
      };
      output.out(`${count("contract")} and ${count("fulfiller")} match ${lock}.`);
    },
  };
}

/**
 * Matches the verdicts to the flags on an offer: the one named, or the run's latest. The run is
 * read only when there are verdicts to match, so a plain approval is one call to the API.
 */
async function verdictsOn(
  review: ReviewApi,
  runId: string,
  offerSeq: number | undefined,
  args: readonly string[],
) {
  if (args.length === 0) return [];
  const detail = await review.show(runId);
  return resolveVerdicts(args, findingsOn(detail.history, offerSeq ?? detail.offerSeq));
}

/**
 * A reviewer's answers as the API takes them, or nothing when none were given: the command
 * hands over an empty set then, and an empty set on a contract with no judgment would be
 * refused as answers to questions it doesn't ask.
 */
function answersOf(answers: Readonly<Record<string, unknown>> | undefined) {
  if (answers === undefined || Object.keys(answers).length === 0) return {};
  // The handler parses each as JSON or text, so each is JSON; the API parses them again.
  return { answers: answers as z.input<typeof correctInputSchema>["answers"] & object };
}

/**
 * What a decision did. A decision that meant to settle the run and didn't is a failure: the
 * blockers that stood are the person's to act on, so they exit 1 with one line each.
 */
function reportReview(
  runId: string,
  by: string,
  result: ReviewResult,
  action: "approve" | "correct" | "reject",
): string[] {
  if (result.status === "settled") {
    const lines = [`${runId} settled by ${by}.`];
    for (const [field, value] of Object.entries(result.values ?? {})) {
      lines.push(`  ${field}  ${JSON.stringify(value)}`);
    }
    return lines;
  }
  if (result.status === "rejected" && action === "reject") return [`${runId} rejected by ${by}.`];
  // Nothing of the run's own stands: its decision is recorded, and the chain settles later.
  if (
    result.chainWaits !== undefined &&
    result.blockers.length === 0 &&
    result.missing.length === 0 &&
    action !== "reject"
  ) {
    return [
      `${runId} ${action === "approve" ? "approved" : "corrected"} by ${by}.`,
      ...chainWaitLines(runId, result),
    ];
  }

  const problems = [`${runId} isn't settled: it is ${result.status}.`];
  for (const blocker of result.blockers) {
    problems.push(`  blocker ${blocker.checkId} at ${blocker.path.join(", ")}: ${blocker.message}`);
  }
  for (const field of result.missing) problems.push(`  missing ${field}`);
  if (result.blockers.length > 0 || result.missing.length > 0) {
    problems.push(
      action === "approve"
        ? "Correct the values, or settle despite what stands with: stillpoint correct --override <reason>"
        : "Correct them, or settle despite what stands with --override <reason>.",
    );
  }
  throw new CommandFailure(problems);
}

/** What a run's chain still waits on before it settles together, one line each. */
function chainWaitLines(runId: string, result: ReviewResult): string[] {
  const waits = result.chainWaits ?? [];
  if (waits.length === 0) return [`${runId} is ${result.status}.`];
  return [
    `${runId} settles with its chain, which waits on:`,
    ...waits.map((wait) => `  ${wait.message}`),
  ];
}
