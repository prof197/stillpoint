import type { JudgmentRequest } from "../../contract/index.ts";
import type { TokenUsage } from "../prices.ts";

/** An HTTP request without its key, so it can be measured and logged before the key is read. */
export interface ProviderRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Readonly<Record<string, unknown>>;
}

/**
 * A reply read: what it was billed, and the answers it holds as JSON, or why it holds none. The
 * usage is read apart from the answers, so a reply whose answers are unusable is still costed.
 */
export interface ProviderReply {
  readonly usage: TokenUsage;
  readonly answers:
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: string };
}

/**
 * How one provider is asked a judgment's questions in a single call that forces a structured
 * reply. Each provider's module implements one over its documented HTTP API; the live source
 * never sees a wire format.
 */
export interface JudgmentProvider {
  /** The provider as a pinned model names it: `anthropic`. */
  readonly provider: string;
  /** The environment variable its key is read from, at call time. */
  readonly keyVariable: string;
  /** The request asking the model the questions, holding at most `maxTokens` of output. */
  request(request: JudgmentRequest, options: { readonly maxTokens: number }): ProviderRequest;
  /** The headers that carry the key, added only when the request is sent. */
  authHeaders(key: string): Readonly<Record<string, string>>;
  /** Reads a successful reply; throws when even its usage can't be read. */
  parse(body: unknown): ProviderReply;
  /** The provider's own message from an error reply's body, if it has one. */
  errorMessage(body: unknown): string | undefined;
}
