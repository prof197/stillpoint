import type { PinnedModel } from "../contract/index.ts";

/** A model's list prices, in US dollars per million tokens, with when and where they were read. */
export interface ModelPrice {
  readonly inputUsdPerMTok: number;
  readonly outputUsdPerMTok: number;
  /** The day the price was checked, ISO 8601. */
  readonly checkedAt: string;
  readonly source: string;
}

/** Prices by `<provider>/<model id>`. */
export type PriceTable = Readonly<Record<string, ModelPrice>>;

/**
 * The list prices a judgment call is costed at. A model with no entry has no price, and a live
 * judgment refuses to call it rather than guess: a guessed price would let a cap pass a call it
 * should have stopped. Adding a model is a reviewed code change, like raising a cap.
 */
export const JUDGMENT_PRICES: PriceTable = {
  "anthropic/claude-sonnet-5-5": {
    inputUsdPerMTok: 2,
    outputUsdPerMTok: 10,
    checkedAt: "2026-12-06",
    source: "https://platform.claude.com/docs/en/about-claude/pricing",
  },
};

export function priceKey(model: PinnedModel): string {
  return `${model.provider}/${model.id}`;
}

/** The model's price, or undefined when the table has none. */
export function priceOf(model: PinnedModel, prices: PriceTable = JUDGMENT_PRICES) {
  return Object.hasOwn(prices, priceKey(model)) ? prices[priceKey(model)] : undefined;
}

export interface TokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What tokens cost at a price, in US dollars. */
export function costOf(price: ModelPrice, usage: TokenUsage): number {
  return (
    (usage.inputTokens * price.inputUsdPerMTok + usage.outputTokens * price.outputUsdPerMTok) /
    1_000_000
  );
}

/**
 * The most input tokens a request body can be billed as. No token stands for less than one byte
 * of the text it encodes, so the text's tokens are at most its bytes, and the body holds all of
 * that text. What it doesn't hold is what the provider wraps around it (role markers, the
 * output-format preamble), a few hundred tokens in practice: doubling the bytes and adding 8,192
 * covers that many times over. It is the bound the agent evals' spend cap uses, so a judgment
 * call is held to the same arithmetic as every other call.
 */
export function inputTokenBound(bodyBytes: number): number {
  return 2 * bodyBytes + 8_192;
}

/** A call's worst case before it's sent: its body's input bound and its max output tokens. */
export interface WorstCase {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

/**
 * Bounds a call's cost before it's sent, so a caller can refuse one that could pass a cap. An
 * unpriced model gives an error rather than a guess.
 */
export function worstCase(
  model: PinnedModel,
  call: { readonly bodyBytes: number; readonly maxOutputTokens: number },
  prices: PriceTable = JUDGMENT_PRICES,
): { ok: true; worst: WorstCase } | { ok: false; error: string } {
  const price = priceOf(model, prices);
  if (price === undefined) return { ok: false, error: unpriced(model) };
  const usage = {
    inputTokens: inputTokenBound(call.bodyBytes),
    outputTokens: call.maxOutputTokens,
  };
  return { ok: true, worst: { ...usage, costUsd: costOf(price, usage) } };
}

export function unpriced(model: PinnedModel): string {
  return `No price for ${priceKey(model)}; a judgment won't call a model it can't cost`;
}
