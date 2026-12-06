import { readFileSync } from "node:fs";
import { z } from "zod";
import type { FillDeps } from "./agent.ts";
import { Budget, SPEND_FILE } from "./budget.ts";
import { EVAL_CONTRACTS } from "./contracts.ts";
import { readPrices } from "./prices.ts";
import type { Adapter, BaseConfig } from "./providers/adapter.ts";
import {
  anthropicAdapter,
  anthropicConfigSchema,
  anthropicFulfiller,
} from "./providers/anthropic.ts";
import { googleAdapter, googleConfigSchema, googleFulfiller } from "./providers/google.ts";
import { openaiAdapter, openaiConfigSchema, openaiFulfiller } from "./providers/openai.ts";
import type { Provider } from "./results.ts";

/**
 * The live fulfillers, one per provider and model tier, configured from `models.json`, spending
 * through the committed spend log and the committed price table, with keys read from the
 * environment at each call. Nothing here touches the network until a run calls one.
 */

export const MODELS_FILE = new URL("./models.json", import.meta.url);

/**
 * Two tiers of model per provider: a mid-size model and a cheap one. A live run takes one tier,
 * so the dry run prices both and the choice is made against its numbers.
 */
export const tierSchema = z.enum(["mid", "cheap"]);
export type Tier = z.output<typeof tierSchema>;

const tierModelsSchema = z.strictObject({
  anthropic: anthropicConfigSchema,
  openai: openaiConfigSchema,
  google: googleConfigSchema,
});

export const modelsSchema = z.strictObject({ mid: tierModelsSchema, cheap: tierModelsSchema });
export type Models = z.output<typeof modelsSchema>;

export function readModels(path: string | URL = MODELS_FILE): Models {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${String(path)}: not JSON`);
  }
  const parsed = modelsSchema.safeParse(data);
  if (!parsed.success) throw new Error(`${String(path)}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

// biome-ignore lint/suspicious/noExplicitAny: each provider's adapter has its own config type
export const ADAPTERS: Readonly<Record<Provider, Adapter<any>>> = {
  anthropic: anthropicAdapter,
  openai: openaiAdapter,
  google: googleAdapter,
};

/** The live budget: the committed spend log, priced by the committed table. */
export const liveBudget = new Budget({
  log: SPEND_FILE,
  prices: () => readPrices(),
  now: () => new Date().toISOString(),
});

export function liveDeps(provider: Provider, budget: Budget = liveBudget): FillDeps {
  const variable = ADAPTERS[provider].keyVariable;
  return {
    // Looked up at each call rather than captured, so nothing holds a reference made earlier.
    fetch: (input, init) => globalThis.fetch(input, init),
    apiKey: () => process.env[variable],
    budget,
    contracts: EVAL_CONTRACTS.map((entry) => entry.contract),
  };
}

const models = readModels();

/** A provider's fulfiller at a tier, configured from `models.json`, spending live. */
export function liveAgent(provider: Provider, tier: Tier, all: Models = models) {
  const deps = liveDeps(provider);
  switch (provider) {
    case "anthropic":
      return anthropicFulfiller(all[tier].anthropic, deps);
    case "openai":
      return openaiFulfiller(all[tier].openai, deps);
    case "google":
      return googleFulfiller(all[tier].google, deps);
  }
}

// One export per fulfiller name, so the check command holds each provider's code to its
// fingerprint; a tier changes only the configuration, which each run records by its hash.
export const anthropicAgent = liveAgent("anthropic", "mid");
export const openaiAgent = liveAgent("openai", "mid");
export const googleAgent = liveAgent("google", "mid");

/** A provider's model config at a tier, as `models.json` holds it. */
export function configOf(provider: Provider, tier: Tier, all: Models = models): BaseConfig {
  return all[tier][provider];
}
