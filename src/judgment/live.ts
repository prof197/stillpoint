import type {
  JudgmentReply,
  JudgmentRequest,
  JudgmentSource,
  PinnedModel,
} from "../contract/index.ts";
import { messageOf, parseAnswers } from "./answers.ts";
import {
  costOf,
  JUDGMENT_PRICES,
  type ModelPrice,
  type PriceTable,
  priceOf,
  type TokenUsage,
  unpriced,
  type WorstCase,
  worstCase,
} from "./prices.ts";
import { anthropicProvider } from "./providers/anthropic.ts";
import type { JudgmentProvider, ProviderRequest } from "./providers/provider.ts";

/** The providers a live judgment can call, by the name a pinned model gives. */
export const JUDGMENT_PROVIDERS: Readonly<Record<string, JudgmentProvider>> = {
  anthropic: anthropicProvider,
};

/**
 * The most output tokens one judgment call may bill, thinking included. The answers themselves
 * are a few dozen tokens; the rest is room for the model's thinking, so a judgment rarely fails
 * for want of it, while the worst case stays a few cents at the pinned model's price.
 */
export const JUDGMENT_MAX_TOKENS = 8_192;

/** What a call is built from: the providers it can reach, their prices and its output limit. */
export interface CallOptions {
  readonly providers?: Readonly<Record<string, JudgmentProvider>>;
  readonly prices?: PriceTable;
  readonly maxTokens?: number;
}

/** A call about to be sent, with its worst case, for a caller that holds calls to a cap. */
export interface HeldCall {
  readonly model: PinnedModel;
  readonly bodyBytes: number;
  readonly maxOutputTokens: number;
  readonly worst: WorstCase;
}

/** What a sent call was billed, as its reply's usage says, priced at list. */
export interface SpentCall {
  readonly model: PinnedModel;
  readonly usage: TokenUsage;
  readonly costUsd: number;
  /** The worst case the call was allowed at, which its cost should never pass. */
  readonly allowedUsd: number;
}

export interface LiveJudgmentOptions extends CallOptions {
  readonly fetch?: typeof fetch;
  /** Where keys are read, at each call; the process's environment by default. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** How long a call may take before it's abandoned, in milliseconds. */
  readonly timeoutMs?: number;
  /**
   * Called with each call's worst case before it's sent. Throwing refuses the call, and nothing
   * is sent: the agent evals hold judgment calls to their spend cap this way.
   */
  readonly hold?: (call: HeldCall) => void | Promise<void>;
  /** Called once a sent call's usage is known, before its answers are read. */
  readonly spent?: (call: SpentCall) => void | Promise<void>;
}

/**
 * A judgment source that asks the request's pinned model, one call per request. Every failure
 * is a reply, never a throw, with what it cost: an unknown provider, an unpriced model, a
 * missing key, a refused hold, an HTTP error, or answers that don't match their questions. The
 * key is read from the environment when the call is made and goes nowhere but its header.
 */
export function liveJudgment(options: LiveJudgmentOptions = {}): JudgmentSource {
  const { timeoutMs = 120_000 } = options;
  return async (request): Promise<JudgmentReply> => {
    const failed = (error: string, costUsd = 0): JudgmentReply => ({ ok: false, error, costUsd });
    const call = prepare(request, options);
    if (!call.ok) return failed(call.error);
    const { provider, price, http, body, bodyBytes, worst, maxTokens } = call;
    const key = (options.env ?? process.env)[provider.keyVariable];
    if (key === undefined || key === "") {
      return failed(`Live judgment needs ${provider.keyVariable} in the environment`);
    }
    try {
      await options.hold?.({ model: request.model, bodyBytes, maxOutputTokens: maxTokens, worst });
    } catch (error) {
      return failed(`The call was held back: ${messageOf(error)}`);
    }

    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(http.url, {
        method: "POST",
        headers: { ...http.headers, ...provider.authHeaders(key) },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      return failed(`The call to ${request.model.provider} failed: ${messageOf(error)}`);
    }
    let data: unknown;
    try {
      data = JSON.parse(await response.text());
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      // An error reply isn't billed.
      const said = provider.errorMessage(data);
      return failed(
        `${request.model.provider} answered ${response.status}${said === undefined ? "" : `: ${said}`}`,
      );
    }

    let reply: ReturnType<JudgmentProvider["parse"]>;
    try {
      reply = provider.parse(data);
    } catch (error) {
      // A reply whose usage can't be read was still billed; counting its worst case keeps a cap
      // from losing track of it.
      await options.spent?.({
        model: request.model,
        usage: { inputTokens: worst.inputTokens, outputTokens: worst.outputTokens },
        costUsd: worst.costUsd,
        allowedUsd: worst.costUsd,
      });
      return failed(`The reply couldn't be read: ${messageOf(error)}`, worst.costUsd);
    }
    const costUsd = costOf(price, reply.usage);
    await options.spent?.({
      model: request.model,
      usage: reply.usage,
      costUsd,
      allowedUsd: worst.costUsd,
    });
    if (!reply.answers.ok) return failed(reply.answers.error, costUsd);
    const parsed = parseAnswers(request.questions, reply.answers.value);
    if (!parsed.ok) {
      return failed(`The model's answers don't match the questions: ${parsed.error}`, costUsd);
    }
    return { ok: true, answers: parsed.answers, cached: false, costUsd };
  };
}

type Prepared =
  | {
      readonly ok: true;
      readonly provider: JudgmentProvider;
      readonly price: ModelPrice;
      readonly http: ProviderRequest;
      readonly body: string;
      readonly bodyBytes: number;
      readonly maxTokens: number;
      readonly worst: WorstCase;
    }
  | { readonly ok: false; readonly error: string };

function prepare(request: JudgmentRequest, options: CallOptions): Prepared {
  const {
    providers = JUDGMENT_PROVIDERS,
    prices = JUDGMENT_PRICES,
    maxTokens = JUDGMENT_MAX_TOKENS,
  } = options;
  const provider = Object.hasOwn(providers, request.model.provider)
    ? providers[request.model.provider]
    : undefined;
  if (provider === undefined) return { ok: false, error: noProvider(request.model) };
  const price = priceOf(request.model, prices);
  if (price === undefined) return { ok: false, error: unpriced(request.model) };
  const http = provider.request(request, { maxTokens });
  const body = JSON.stringify(http.body);
  const bodyBytes = Buffer.byteLength(body, "utf8");
  const bound = worstCase(request.model, { bodyBytes, maxOutputTokens: maxTokens }, prices);
  if (!bound.ok) return bound;
  return { ok: true, provider, price, http, body, bodyBytes, maxTokens, worst: bound.worst };
}

/**
 * The most a live judgment's call for this request could cost, before anything is sent, from
 * the very body it would send: for a dry run's estimate, or a cap. An unknown provider or an
 * unpriced model is an error, never a guess.
 */
export function judgmentWorstCase(
  request: JudgmentRequest,
  options: CallOptions = {},
): { ok: true; bodyBytes: number; worst: WorstCase } | { ok: false; error: string } {
  const call = prepare(request, options);
  return call.ok ? { ok: true, bodyBytes: call.bodyBytes, worst: call.worst } : call;
}

function noProvider(model: PinnedModel): string {
  return `No judgment provider "${model.provider}", which ${model.id} needs`;
}

/**
 * Why live judgment can't serve these models, one line each: a provider with no caller, or a
 * key missing from the environment. A server checks before it starts, so a missing key is found
 * at launch, not by the first run that needs it.
 */
export function liveJudgmentProblems(
  models: readonly PinnedModel[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  providers: Readonly<Record<string, JudgmentProvider>> = JUDGMENT_PROVIDERS,
): string[] {
  const problems = new Set<string>();
  for (const model of models) {
    const provider = Object.hasOwn(providers, model.provider)
      ? providers[model.provider]
      : undefined;
    if (provider === undefined) problems.add(noProvider(model));
    else if (!env[provider.keyVariable]) {
      problems.add(`Live judgment needs ${provider.keyVariable} in the environment`);
    }
  }
  return [...problems];
}
