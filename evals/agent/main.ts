import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Budget, SPEND_FILE } from "./budget.ts";
import { EVAL_CONTRACTS, readInputs } from "./contracts.ts";
import { dryRun } from "./dry-run.ts";
import { ADAPTERS, liveAgent, liveBudget, readModels, tierSchema } from "./fulfillers.ts";
import { runHarness } from "./harness.ts";
import { PRICES_FILE, priceKey, readPrices } from "./prices.ts";
import { describeError } from "./redact.ts";
import { LEDGERS_DIR, type Provider, providerSchema, RESULTS_FILE } from "./results.ts";

/**
 * The agent-eval harness from the command line.
 *
 *   --dry-run   what a live run would cost, with no network and no key
 *   --live      runs every input with every provider, calling the models; needs the keys
 *   --tier mid|cheap                      the models to run; --live needs one, and --dry-run
 *                                         prices both tiers without it
 *   --providers anthropic,openai,google   (all by default)
 *   --contracts expense_split,...         (all by default)
 *   --prices <file>                       a price table for --dry-run only; live always uses
 *                                         the committed prices.json
 */

const USAGE =
  "usage: main.ts --dry-run|--live [--tier mid|cheap (needed for --live)] [--providers a,b] [--contracts x,y] [--prices <file> (dry run only)]";

export async function main(
  argv: readonly string[],
  out: (line: string) => void,
  /** The committed price table; tests point it at a fixture. */
  pricesFile: string = fileURLToPath(PRICES_FILE),
): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "dry-run": { type: "boolean", default: false },
      live: { type: "boolean", default: false },
      tier: { type: "string" },
      providers: { type: "string" },
      contracts: { type: "string" },
      prices: { type: "string" },
    },
    strict: true,
  });
  if (values["dry-run"] === values.live) {
    out(USAGE);
    return 2;
  }
  const providers = listOf(values.providers, providerSchema.options).map((name) =>
    providerSchema.parse(name),
  );
  const names = EVAL_CONTRACTS.map((entry) => entry.contract.name);
  const chosen = listOf(values.contracts, names);
  for (const name of chosen) {
    if (!names.includes(name)) {
      out(`No contract "${name}"; the harness has ${names.join(", ")}.`);
      return 2;
    }
  }
  const contracts = EVAL_CONTRACTS.filter((entry) => chosen.includes(entry.contract.name));
  const tier = values.tier === undefined ? undefined : tierSchema.safeParse(values.tier).data;
  if (values.tier !== undefined && tier === undefined) {
    out(`No tier "${values.tier}"; the tiers are ${tierSchema.options.join(", ")}.`);
    return 2;
  }
  const models = readModels();

  if (values["dry-run"]) {
    const pricesFrom = values.prices ?? pricesFile;
    const spend = new Budget({
      log: SPEND_FILE,
      prices: () => readPrices(pricesFrom),
      now: () => "",
    });
    out(
      await dryRun({
        plans: (tier === undefined ? tierSchema.options : [tier]).flatMap((planTier) =>
          providers.flatMap((provider) =>
            contracts.map((contract) => ({
              tier: planTier,
              provider,
              adapter: ADAPTERS[provider],
              config: models[planTier][provider],
              contract,
              inputs: readInputs(contract),
            })),
          ),
        ),
        prices: readPrices(pricesFrom),
        pricesFrom: values.prices ?? "evals/agent/prices.json",
        spentUsd: spend.spent(),
        spendFrom: "evals/agent/spend.jsonl",
      }),
    );
    return 0;
  }

  if (values.prices !== undefined) {
    out("--prices is for --dry-run only; a live run is priced by the committed prices.json.");
    return 2;
  }
  if (tier === undefined) {
    out(`--live needs --tier ${tierSchema.options.join("|")}; nothing was called.`);
    return 2;
  }
  const missingKeys = providers
    .map((provider) => ADAPTERS[provider].keyVariable)
    .filter((variable) => (process.env[variable] ?? "") === "");
  if (missingKeys.length > 0) {
    out(`--live needs ${missingKeys.join(", ")} in the environment; nothing was called.`);
    return 1;
  }
  const prices = readPrices(pricesFile);
  const unpriced = providers
    .map((provider) => priceKey(provider, models[tier][provider].model))
    .filter((key) => prices.models[key] === undefined);
  if (unpriced.length > 0) {
    out(`No price for ${unpriced.join(", ")} in prices.json; nothing was called.`);
    return 1;
  }

  const started = new Date();
  const session = `run-${started.toISOString().replace(/[-:.]/g, "")}`;
  const results = await runHarness({
    inputs: contracts.flatMap((contract) => readInputs(contract)),
    agents: providers.map((provider: Provider) => ({
      provider,
      model: models[tier][provider].model,
      fulfiller: liveAgent(provider, tier, models),
    })),
    budget: liveBudget,
    now: () => new Date().toISOString(),
    session,
    ledgersDir: fileURLToPath(LEDGERS_DIR),
    resultsFile: fileURLToPath(RESULTS_FILE),
    log: out,
  });
  const mine = results.runs.filter((run) => run.runId.startsWith(session));
  const cost = mine.reduce((sum, run) => sum + run.costUsd, 0);
  out(`${mine.length} runs, $${cost.toFixed(4)}; $${liveBudget.spent().toFixed(4)} spent in all.`);
  return 0;
}

function listOf(value: string | undefined, all: readonly string[]): string[] {
  if (value === undefined) return [...all];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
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
