import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Provider } from "./results.ts";

/**
 * The list prices every cost is figured at: `prices.json`, one entry per `<provider>/<model>`,
 * each with the day it was checked and where. A model with no entry has no price, and the
 * harness refuses to call it rather than guess.
 */

export const PRICES_FILE = new URL("./prices.json", import.meta.url);

const usdPerMTok = z.number().positive().finite();

export const priceSchema = z.strictObject({
  inputUsdPerMTok: usdPerMTok,
  outputUsdPerMTok: usdPerMTok,
  checkedAt: z.iso.date(),
  source: z.url(),
});
export type Price = z.output<typeof priceSchema>;

export const priceTableSchema = z.strictObject({
  models: z.record(z.string().regex(/^(anthropic|openai|google)\/[^/\s]+$/), priceSchema),
});
export type PriceTable = z.output<typeof priceTableSchema>;

export function readPrices(path: string | URL = PRICES_FILE): PriceTable {
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${String(path)}: not JSON`);
  }
  const parsed = priceTableSchema.safeParse(data);
  if (!parsed.success) throw new Error(`${String(path)}: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function priceKey(provider: Provider, model: string): string {
  return `${provider}/${model}`;
}

/** A call to a model the table doesn't price, refused before anything is sent. */
export class UnpricedModelError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(`No price for ${key} in the price table; the harness won't call a model it can't cost`);
    this.name = "UnpricedModelError";
    this.key = key;
  }
}

export function priceOf(table: PriceTable, provider: Provider, model: string): Price {
  const key = priceKey(provider, model);
  const price = table.models[key];
  if (price === undefined) throw new UnpricedModelError(key);
  return price;
}

/** What a number of tokens costs at a model's list prices, in US dollars. */
export function costOf(price: Price, tokens: { input: number; output: number }): number {
  return (
    (tokens.input * price.inputUsdPerMTok + tokens.output * price.outputUsdPerMTok) / 1_000_000
  );
}
