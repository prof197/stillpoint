/**
 * Keeps API keys out of everything the harness says or writes. Each provider's key travels only
 * in a request header, never in a URL, but an error can still echo a header or a URL back: a
 * proxy's message, a provider quoting the request, a network error naming what it sent. So every
 * message that leaves a provider call is passed through `redact` first, and the errors it
 * becomes carry no `cause`, which could hold the request itself.
 */

const REDACTED = "[redacted]";

// Shapes a key takes even when the harness doesn't know its value: a bearer token, a key in a
// query string or a header line, and each provider's own key prefixes.
const PATTERNS: readonly RegExp[] = [
  /\b(Bearer\s+)[^\s"',;]+/gi,
  /([?&](?:key|api_key|apikey|access_token)=)[^&\s"']+/gi,
  /\b((?:x-api-key|x-goog-api-key|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',;}]+/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
  /\bAIza[0-9A-Za-z_-]{16,}/g,
];

/** The text with every known secret, and anything shaped like a key, replaced. */
export function redact(text: string, secrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of secrets) {
    // A short value would redact ordinary words; real keys are far longer.
    if (secret === undefined || secret.length < 8) continue;
    out = out.split(secret).join(REDACTED);
  }
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match, prefix: unknown) =>
      typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}${REDACTED}` : REDACTED,
    );
  }
  return out;
}

/**
 * A provider call that failed for a reason that isn't the agent's work: an error reply, a
 * network failure, a reply that doesn't match the provider's documented shape, or a missing
 * key. Its message is redacted when it's made, and it never keeps the original error.
 */
export class ProviderError extends Error {
  /**
   * Whether trying again could go differently: a network failure, an HTTP 5xx or 429, or a
   * reply that doesn't parse. A refused key or a bad request would fail the same way again.
   */
  readonly retryable: boolean;

  constructor(
    message: string,
    options: { readonly secrets?: readonly (string | undefined)[]; readonly retryable: boolean },
  ) {
    super(redact(message, options.secrets ?? []));
    this.name = "ProviderError";
    this.retryable = options.retryable;
    // The stack repeats the message, which is already redacted; nothing else is kept.
  }
}

/** Whether an HTTP status is worth one more try. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** The message of anything thrown, redacted. */
export function describeError(error: unknown, secrets: readonly (string | undefined)[] = []) {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return redact(message, secrets);
}
