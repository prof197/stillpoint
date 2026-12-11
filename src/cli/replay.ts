import type { AnyContract, JudgmentSource } from "../contract/index.ts";
import {
  cachedSource,
  estimatingJudgment,
  fileCache,
  JUDGMENT_PROVIDERS,
  type JudgmentEstimate,
  judgmentEstimate,
  type LiveJudgmentOptions,
  limitSpending,
  liveJudgment,
  liveJudgmentProblems,
} from "../judgment/index.ts";
import {
  type LabeledCase,
  type Ledger,
  parseReplayPopulation,
  populationKey,
} from "../ledger/index.ts";
import { DEFAULT_BLOCKED_SUBMIT_LIMIT } from "../loop/index.ts";
import {
  type AnyFulfiller,
  isFulfiller,
  judgeReplay,
  type PreviewedRun,
  previewReplay,
  REPLAY_REVIEWER,
  type ReplayOf,
  type ReplayPreview,
  replayCases,
  replaysAwaiting,
} from "../run/index.ts";
import { type ImportModule, importFromPath } from "./check.ts";
import { loadContractVersions } from "./contracts.ts";
import { CommandFailure, type Handlers, type Output } from "./handlers.ts";
import { DEFAULT_ANSWERS, readJudgedFiles } from "./judged.ts";

export interface ReplayHandlerOptions {
  /** Opens the ledger at `db`, which holds the cases and takes the replays. */
  readonly openLedger?: (db: string) => Promise<Ledger>;
  /** The instant, ISO 8601, a replay or a judgment is recorded at. */
  readonly now?: () => string;
  readonly output: Output;
  readonly importModule?: ImportModule;
  /**
   * How `--live` reaches the pinned model: its fetch, environment, providers and prices. Tests
   * pass a fake provider; the command uses the real ones and the process's environment.
   */
  readonly live?: LiveJudgmentOptions;
}

/** The `replay`, `replay waiting` and `replay judge` commands' handlers. */
export function replayHandlers(
  options: ReplayHandlerOptions,
): Pick<Handlers, "replay" | "replayWaiting" | "replayJudge"> {
  const { output, importModule = importFromPath, live = {} } = options;
  const print = (lines: readonly string[]) => {
    for (const line of lines) output.out(line);
  };
  const needs = (command: string) => {
    const { openLedger, now } = options;
    if (openLedger === undefined || now === undefined) {
      const lacking = [
        ...(openLedger === undefined ? ["a ledger to open"] : []),
        ...(now === undefined ? ["a clock to read"] : []),
      ];
      throw new CommandFailure([
        `stillpoint ${command} isn't available here: it needs ${lacking.join(" and ")}`,
      ]);
    }
    return { openLedger, now };
  };

  return {
    async replay(args) {
      const { openLedger, now } = needs("replay");
      const problems = flagProblems(args);
      if (problems.length > 0) throw new CommandFailure(problems);
      const given =
        args.population === undefined
          ? undefined
          : (parseReplayPopulation(args.population)?.live ?? args.population);
      const label = args.label ?? (given === undefined ? undefined : labelIn(given));

      let contract: AnyContract;
      let fulfiller: AnyFulfiller;
      if (given === undefined) {
        ({ contract, fulfiller } = await workedOut(
          args.contracts,
          args.fulfiller,
          label,
          importModule,
        ));
        print([`Population: ${keyOf(contract, fulfiller, label)}`]);
      } else {
        contract = await contractOf(given, args.contracts, importModule);
        fulfiller = await fulfillerOf(given, contract, label, args.fulfiller, importModule);
      }
      const models = contract.judgment === undefined ? [] : [contract.judgment.model];
      if (args.live) {
        const missing = liveJudgmentProblems(
          models,
          live.env ?? process.env,
          live.providers ?? JUDGMENT_PROVIDERS,
        );
        if (missing.length > 0) throw new CommandFailure(missing);
      }

      const ledger = await openLedger(args.db);
      const cases = casesOf(await ledger.cases(), contract);
      const { answers } = readJudgedFiles({ answers: args.answers });
      const shared = {
        ledger,
        ...(label === undefined ? {} : { label }),
        ...(answers === undefined ? {} : { answers }),
      };

      // A live pass prints the estimate first, so the spend it's about to risk is on screen
      // before the first call, whatever the limit lets through.
      if (args.dryRun || args.live) {
        const estimating = estimatingJudgment(live);
        const preview = await previewReplay(contract, cases, fulfiller, {
          ...shared,
          judgment: estimating.source,
        });
        const estimate = judgmentEstimate(estimating.requests(), callsPerRequest(contract));
        if (args.dryRun) {
          print([
            "Dry run: nothing is recorded and no model is asked.",
            ...passLines(contract, cases.length, preview, preview.runs),
            ...estimateLines(estimate),
          ]);
          return;
        }
        print(estimateLines(estimate));
      }

      const maxUsd = args.maxUsd ?? 0;
      const limited = args.live
        ? limitSpending(liveJudgment(live), { ...live, maxUsd })
        : undefined;
      const judgment: JudgmentSource | undefined =
        limited === undefined
          ? undefined
          : cachedSource(fileCache(args.answers ?? DEFAULT_ANSWERS), limited.source, { now });
      const pass = await replayCases(contract, cases, fulfiller, {
        ...shared,
        ...(judgment === undefined ? {} : { judgment }),
        at: now(),
        by: args.by ?? { ...REPLAY_REVIEWER },
      });
      const runs = pass.runs.map(({ runId, of, replay, scored }) => ({
        runId,
        of,
        replay,
        ...(scored === undefined ? {} : { scores: scored.fields }),
      }));
      print(passLines(contract, cases.length, pass.record, runs));
      if (limited !== undefined) {
        const { sent, refused } = limited.calls();
        print([
          `Judgment: ${count(sent, "call")} sent, ${usd(limited.spentUsd())} spent of ${usd(maxUsd)}${refused === 0 ? "" : `; ${count(refused, "call")} not sent, for the limit`}.`,
        ]);
      }
    },

    async replayWaiting({ db, population }) {
      const { openLedger } = needs("replay waiting");
      const waiting = await replaysAwaiting(
        await openLedger(db),
        population === undefined ? {} : { population },
      );
      if (waiting.length === 0) {
        print(["No replay waits for a person."]);
        return;
      }
      const lines: string[] = [];
      for (const replay of waiting) {
        lines.push(`${replay.runId}  replays ${caseName(replay.of)}  ${replay.population}`);
        for (const { field, value } of replay.fields) {
          lines.push(`  ${field}  ${JSON.stringify(value)}`);
        }
      }
      lines.push(
        "",
        "Judge each new field: stillpoint replay judge <run> --by <name> --right <fields...> --wrong <fields...>",
      );
      print(lines);
    },

    async replayJudge({ db, runId, by, right, wrong }) {
      const { openLedger, now } = needs("replay judge");
      let scored: Awaited<ReturnType<typeof judgeReplay>>;
      try {
        scored = await judgeReplay(await openLedger(db), runId, { by, at: now(), right, wrong });
      } catch (error) {
        throw new CommandFailure([(error as Error).message]);
      }
      const judged = (outcome: string) =>
        scored.fields.filter((field) => field.outcome === outcome).map((field) => field.field);
      const lines = [`${runId} judged by ${by}.`];
      if (judged("right").length > 0) lines.push(`  right  ${judged("right").join(", ")}`);
      if (judged("wrong").length > 0) lines.push(`  wrong  ${judged("wrong").join(", ")}`);
      print(lines);
    },
  };
}

function flagProblems(args: Parameters<Handlers["replay"]>[0]): string[] {
  const problems: string[] = [];
  if (args.dryRun && args.live) {
    problems.push("--dry-run asks no model and --live does: give one of them");
  }
  if (args.live && args.maxUsd === undefined) {
    problems.push("--live needs --max-usd: the most its model calls may spend, in US dollars");
  }
  if (!args.live && args.maxUsd !== undefined) {
    problems.push("--max-usd limits --live's model calls, and only they spend");
  }
  if (args.maxUsd !== undefined && !(Number.isFinite(args.maxUsd) && args.maxUsd > 0)) {
    problems.push(`--max-usd is a number of US dollars above 0, not ${args.maxUsd}`);
  }
  return problems;
}

/** The label a population's key names, which is its last part. */
function labelIn(population: string): string | undefined {
  const at = population.indexOf(" label=");
  return at < 0 ? undefined : population.slice(at + " label=".length);
}

/** The contract version that fills the population, from the modules given. */
async function contractOf(
  population: string,
  modules: readonly string[],
  importModule: ImportModule,
): Promise<AnyContract> {
  const loaded = await loadContractVersions(modules, importModule);
  const head = population.split(" ")[0] ?? "";
  const contract = loaded.find((each) => `${each.name}@${each.version}` === head);
  if (contract === undefined) {
    const given = loaded.map((each) => `${each.name}@${each.version}`);
    throw new CommandFailure([
      `${population} is filled by ${head}, which ${modules.join(", ")} don't export (they export ${given.join(", ")})`,
    ]);
  }
  return contract;
}

/**
 * The population a version with no runs yet replays as, worked out from what the modules export:
 * the latest version of the one contract they export, filled by the one fulfiller the fulfiller
 * module exports. Anything less certain asks for the key, so a pass never lands in a population
 * nobody named.
 */
async function workedOut(
  modules: readonly string[],
  module: string,
  label: string | undefined,
  importModule: ImportModule,
): Promise<{ contract: AnyContract; fulfiller: AnyFulfiller }> {
  const loaded = await loadContractVersions(modules, importModule);
  const names = [...new Set(loaded.map((each) => each.name))];
  const [name] = names;
  if (name === undefined || names.length > 1) {
    throw new CommandFailure([
      `${modules.join(", ")} export ${names.length === 0 ? "no contract" : `${names.join(", ")}`}: give the population key, as stats and review list print it, to say which contract replays`,
    ]);
  }
  const contract = loaded
    .filter((each) => each.name === name)
    .reduce((latest, each) => (each.version > latest.version ? each : latest));
  const fulfillers = await fulfillersIn(module, importModule);
  const [fulfiller] = fulfillers;
  if (fulfiller === undefined || fulfillers.length > 1) {
    throw new CommandFailure([
      `${module} exports ${fulfillers.length} fulfillers: give the population key to say which replays; with ${contract.name}@${contract.version}, they fill:`,
      ...[...new Set(fulfillers.map((each) => keyOf(contract, each, label)))].map(
        (key) => `  ${key}`,
      ),
    ]);
  }
  return { contract, fulfiller };
}

/** The live population a fulfiller makes with a contract version and a label. */
function keyOf(contract: AnyContract, fulfiller: AnyFulfiller, label: string | undefined): string {
  return populationKey({
    contract: { name: contract.name, version: contract.version },
    fulfiller: { ...fulfiller.identity },
    ...(label === undefined ? {} : { label }),
  });
}

async function fulfillersIn(module: string, importModule: ImportModule): Promise<AnyFulfiller[]> {
  let exports: Record<string, unknown>;
  try {
    exports = await importModule(module);
  } catch (error) {
    throw new CommandFailure([`${module}: couldn't import it: ${(error as Error).message}`]);
  }
  const fulfillers = Object.values(exports).filter(isFulfiller);
  if (fulfillers.length === 0) throw new CommandFailure([`${module} exports no fulfiller`]);
  return fulfillers;
}

/**
 * The fulfiller the module exports whose identity, with the contract and label, is the
 * population's key: replaying with any other would record its replays as this population's.
 */
async function fulfillerOf(
  population: string,
  contract: AnyContract,
  label: string | undefined,
  module: string,
  importModule: ImportModule,
): Promise<AnyFulfiller> {
  const fulfillers = await fulfillersIn(module, importModule);
  const found = fulfillers.find((fulfiller) => keyOf(contract, fulfiller, label) === population);
  if (found !== undefined) return found;
  throw new CommandFailure([
    `${module} exports no fulfiller of ${population}; with ${contract.name}@${contract.version}, its fulfillers fill:`,
    ...[...new Set(fulfillers.map((each) => keyOf(contract, each, label)))].map(
      (key) => `  ${key}`,
    ),
  ]);
}

/**
 * Every labeled case of the contract, at its version or an earlier one, that settled with
 * accepted values: a rejected case has none to replay against.
 */
function casesOf(all: readonly LabeledCase[], contract: AnyContract): LabeledCase[] {
  const cases = all.filter(
    (labeled) =>
      labeled.contract.name === contract.name &&
      labeled.contract.version <= contract.version &&
      labeled.acceptedValues !== undefined,
  );
  if (cases.length === 0) {
    throw new CommandFailure([
      `No case of ${contract.name} at version ${contract.version} or earlier settled with accepted values, so there's nothing to replay`,
    ]);
  }
  return cases;
}

/**
 * The calls one request may take: a judgment some question lets the fulfiller revise against
 * asks again after each revision, up to the try limit.
 */
function callsPerRequest(contract: AnyContract): number {
  const questions = Object.values(contract.judgment?.questions ?? {});
  return questions.some((question) => question.revise === true) ? DEFAULT_BLOCKED_SUBMIT_LIMIT : 1;
}

type PassRun = Pick<PreviewedRun, "of" | "replay"> & {
  readonly runId?: string;
  readonly scores?: readonly { readonly field: string; readonly outcome: string }[];
};

/** A pass's counts: cases replayed and not, then fields matched, differed and new. */
function passLines(
  contract: AnyContract,
  total: number,
  pass: Pick<ReplayPreview, "population" | "notReplayable">,
  runs: readonly PassRun[],
): string[] {
  const versions = [...new Set([...runs, ...pass.notReplayable].map(versionOf))].sort(
    (a, b) => a - b,
  );
  const lines = [
    `Replayed ${runs.length} of ${count(total, "case")} under ${contract.name} version ${contract.version} (cases from version ${versions.join(", ")}), as ${pass.population}.`,
  ];
  if (pass.notReplayable.length > 0) {
    lines.push(`Not replayable, so not counted: ${pass.notReplayable.length}`);
    for (const missed of pass.notReplayable) lines.push(`  ${caseName(missed)}  ${missed.reason}`);
  }
  const outcomes = runs.flatMap((run) => run.scores ?? []).map((score) => score.outcome);
  const tally = (outcome: string) => outcomes.filter((each) => each === outcome).length;
  lines.push(
    `Fields: ${tally("matched")} matched, ${tally("differed")} differed, ${tally("new")} new.`,
  );
  const offerless = runs.filter((run) => run.scores === undefined);
  if (offerless.length > 0) {
    lines.push(`No offer to score: ${offerless.map((run) => caseName(run.of)).join(", ")}`);
  }
  const unjudged = runs.filter((run) => run.replay.judgmentError !== undefined);
  if (unjudged.length > 0) {
    lines.push(
      `Judgment unanswered on ${count(unjudged.length, "replay")}: ${unjudged.map((run) => caseName(run.of)).join(", ")}`,
    );
  }
  const waiting = runs.filter((run) => run.scores?.some((score) => score.outcome === "new"));
  if (waiting.length > 0) {
    lines.push(
      `${count(waiting.length, "replay")} ${waiting.length === 1 ? "has" : "have"} new fields for a person to judge: stillpoint replay waiting`,
    );
  }
  return lines;
}

function estimateLines(estimate: JudgmentEstimate): string[] {
  if (estimate.requests === 0)
    return ["Judgment: every request has recorded answers; no call needed."];
  const lines = [
    `Judgment: ${count(estimate.requests, "request")} without recorded answers, up to ${count(estimate.calls, "call")}, at most ${usd(estimate.worstUsd)} (${usd(estimate.worstPerCallUsd)} a call at worst).`,
  ];
  for (const problem of estimate.problems) lines.push(`  can't cost: ${problem}`);
  return lines;
}

function versionOf(item: { readonly of: ReplayOf } | ReplayOf): number {
  return "of" in item ? item.of.version : item.version;
}

function caseName(of: ReplayOf): string {
  return `${of.runId}.${of.reviewSeq} (version ${of.version})`;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function usd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}
