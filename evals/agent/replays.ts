import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type AgentEvalInput,
  type AnyContract,
  type AnyFulfiller,
  type Automated,
  agentViewHash,
  cachedSource,
  canonicalJson,
  fileCache,
  type JudgmentSource,
  type LabeledCase,
  type Ledger,
  loadRunFiles,
  MemoryLedger,
  replayCases,
} from "stillpoint";
import { loadContracts } from "../load.ts";
import { Budget, SPEND_FILE } from "./budget.ts";
import { EVAL_CONTRACTS, type EvalContract, readInputs } from "./contracts.ts";
import { type DryRunPlan, dryRun } from "./dry-run.ts";
import {
  ADAPTERS,
  liveAgent,
  liveBudget,
  type Models,
  readModels,
  type Tier,
  tierSchema,
} from "./fulfillers.ts";
import { budgetedSource } from "./judgment.ts";
import { readPrices } from "./prices.ts";
import { describeError } from "./redact.ts";
import { loadReplays, REPLAYS_DIR, writeReplays } from "./replay-files.ts";
import { LEDGERS_DIR, type Provider, providerSchema } from "./results.ts";

/**
 * The agent-eval replay: the agent fulfillers' current versions fill the captured eval cases
 * again, offline, under each contract's current version, every lookup served what the case
 * recorded. Its passes are kept apart from the eval runs, under `replays/`: replay runs are
 * never live runs, and the eval ledgers' generators read every run file they find.
 *
 *   --dry-run   what a live replay would cost, with no network and no key
 *   --live      replays every chosen case through each provider's model; needs the keys
 *   --tier mid|cheap                      the models to replay with (needed for both)
 *   --providers anthropic,openai,google   (all by default)
 */

/** Who records an agent-eval replay pass: the harness, never passing as a person. */
export const AGENT_REPLAYER: Automated = { kind: "automated", name: "agent-eval-replay" };

const ANSWERS_FILE = "answers.jsonl";

/** Captured cases a contract's current version can't be judged on, by version, with why. */
export interface LeftOut {
  readonly version: number;
  readonly cases: number;
  readonly reason: string;
}

/** One contract's cases chosen for replay under its current version. */
export interface CaseChoice {
  readonly entry: EvalContract;
  readonly cases: readonly LabeledCase[];
  readonly leftOut: readonly LeftOut[];
}

/** Every labeled case in the committed eval ledgers. */
export async function committedCases(
  ledgersDir: string = fileURLToPath(LEDGERS_DIR),
): Promise<LabeledCase[]> {
  const ledger = new MemoryLedger();
  for (const dir of readdirSync(ledgersDir, { withFileTypes: true })) {
    if (dir.isDirectory()) await loadRunFiles(join(ledgersDir, dir.name), ledger);
  }
  return [...(await ledger.cases())];
}

/**
 * The cases each contract's current version replays: settled ones, of a kept version whose agent
 * saw the same contract as the current one. A version whose agent view differs called other
 * lookups, so a current agent would ask what the case never recorded, and each run would be paid
 * for only to be reported not replayable; those cases are left out before any call, with why.
 */
export function chooseCases(
  cases: readonly LabeledCase[],
  kept: readonly AnyContract[],
  entries: readonly EvalContract[] = EVAL_CONTRACTS,
): CaseChoice[] {
  return entries.map((entry) => {
    const current = entry.contract;
    const view = agentViewHash(current);
    const chosen: LabeledCase[] = [];
    const left = new Map<string, { version: number; cases: number; reason: string }>();
    const leave = (version: number, reason: string) => {
      const key = `${version} ${reason}`;
      const found = left.get(key) ?? { version, cases: 0, reason };
      left.set(key, { ...found, cases: found.cases + 1 });
    };
    for (const labeled of cases) {
      if (labeled.contract.name !== current.name) continue;
      const { version } = labeled.contract;
      const ran = kept.find((c) => c.name === current.name && c.version === version);
      if (labeled.acceptedValues === undefined) leave(version, "rejected, so nothing was accepted");
      else if (version > current.version) leave(version, "a later version than the current one");
      else if (ran === undefined) leave(version, "its version isn't kept");
      else if (agentViewHash(ran) !== view) {
        leave(version, "its agent saw a different contract, so its lookups differ");
      } else chosen.push(labeled);
    }
    const leftOut = [...left.values()].sort((a, b) => a.version - b.version);
    return { entry, cases: chosen, leftOut };
  });
}

/**
 * The dry run's plans: one run per chosen case, each priced from the eval input it was captured
 * on, so a contract's largest request and its judgment are priced as a live run's would be.
 */
export function replayPlans(
  choices: readonly CaseChoice[],
  providers: readonly Provider[],
  tier: Tier,
  models: Models,
): DryRunPlan[] {
  return providers.flatMap((provider) =>
    choices.map((choice) => ({
      tier,
      provider,
      adapter: ADAPTERS[provider],
      config: models[tier][provider],
      contract: choice.entry,
      inputs: inputsOf(choice),
    })),
  );
}

function inputsOf(choice: CaseChoice): AgentEvalInput[] {
  const byInput = new Map(
    readInputs(choice.entry).map((input) => [canonicalJson(input.input), input]),
  );
  return choice.cases.map((labeled) => {
    const input = byInput.get(canonicalJson(labeled.input));
    if (input === undefined) {
      throw new Error(`Case ${labeled.runId} ran on an input no eval input file holds`);
    }
    return input;
  });
}

export interface ReplayAllOptions {
  readonly choices: readonly CaseChoice[];
  /** Replayed one after another: the same case replayed by two gets two run ids in turn. */
  readonly agents: readonly { readonly provider: Provider; readonly fulfiller: AnyFulfiller }[];
  readonly ledger: Ledger;
  /** The instant each pass is recorded at. */
  readonly now: () => string;
  /** Answers a judged contract's replays; without one, replay never calls a model. */
  readonly judgment?: JudgmentSource;
  readonly log: (line: string) => void;
}

/**
 * One pass per agent and contract. Within an agent, contracts replay side by side: their cases
 * are different runs, so their replays' run ids can't meet.
 */
export async function replayAll(options: ReplayAllOptions): Promise<void> {
  for (const { provider, fulfiller } of options.agents) {
    await Promise.all(
      options.choices
        .filter((choice) => choice.cases.length > 0)
        .map(async (choice) => {
          const pass = await replayCases(choice.entry.contract, choice.cases, fulfiller, {
            ledger: options.ledger,
            at: options.now(),
            by: AGENT_REPLAYER,
            ...(options.judgment !== undefined && { judgment: options.judgment }),
          });
          options.log(
            `${provider} ${choice.entry.contract.name}@${choice.entry.contract.version}: ${pass.runs.length} replayed, ${pass.record.notReplayable.length} not replayable`,
          );
        }),
    );
  }
}

const USAGE = "usage: replays.ts --dry-run|--live --tier mid|cheap [--providers a,b]";

export async function main(argv: readonly string[], out: (line: string) => void): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "dry-run": { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      tier: { type: "string" },
      providers: { type: "string" },
    },
    strict: true,
  });
  const tier = tierSchema.safeParse(values.tier).data;
  if (values["dry-run"] === values.live || tier === undefined) {
    out(USAGE);
    return 2;
  }
  const providers = (values.providers?.split(",") ?? providerSchema.options).map((name) =>
    providerSchema.parse(name.trim()),
  );
  const models = readModels();
  const kept = await loadContracts(new URL("../../examples/", import.meta.url));
  const choices = chooseCases(await committedCases(), kept);
  for (const choice of choices) {
    const { name, version } = choice.entry.contract;
    out(`${name}@${version}: ${choice.cases.length} cases to replay`);
    for (const left of choice.leftOut) {
      out(`  left out: ${left.cases} of version ${left.version}, ${left.reason}`);
    }
  }

  if (values["dry-run"]) {
    const spend = new Budget({ log: SPEND_FILE, prices: () => readPrices(), now: () => "" });
    out(
      await dryRun({
        plans: replayPlans(choices, providers, tier, models),
        prices: readPrices(),
        pricesFrom: "evals/agent/prices.json",
        spentUsd: spend.spent(),
        spendFrom: "evals/agent/spend.jsonl",
      }),
    );
    return 0;
  }

  const missing = providers
    .map((provider) => ADAPTERS[provider].keyVariable)
    .filter((variable) => (process.env[variable] ?? "") === "");
  if (missing.length > 0) {
    out(`--live needs ${missing.join(", ")} in the environment; nothing was called.`);
    return 1;
  }
  const dir = fileURLToPath(REPLAYS_DIR);
  const ledger = new MemoryLedger();
  // A pass adds to the committed ones, so the same case replayed again gets a run of its own.
  for (const dirent of readdirSync(fileURLToPath(LEDGERS_DIR), { withFileTypes: true })) {
    if (dirent.isDirectory()) {
      await loadRunFiles(join(fileURLToPath(LEDGERS_DIR), dirent.name), ledger);
    }
  }
  await loadReplays(dir, ledger);
  mkdirSync(dir, { recursive: true });
  const judgment = cachedSource(fileCache(join(dir, ANSWERS_FILE)), budgetedSource(liveBudget));
  const agents = providers.map((provider) => ({ provider, fulfiller: liveAgent(provider, tier) }));
  await replayAll({
    choices,
    agents,
    ledger,
    now: () => new Date().toISOString(),
    judgment,
    log: out,
  });
  await writeReplays(
    ledger,
    dir,
    Object.fromEntries(
      agents.map(({ provider, fulfiller }) => [
        fulfiller.configHash,
        { provider, model: models[tier][provider].model },
      ]),
    ),
  );
  out(`$${liveBudget.spent().toFixed(4)} spent in all.`);
  return 0;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2), (line) => console.log(line)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const keys = Object.values(ADAPTERS).map((adapter) => process.env[adapter.keyVariable]);
      console.error(describeError(error, keys));
      process.exitCode = 1;
    },
  );
}
