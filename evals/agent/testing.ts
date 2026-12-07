import { join } from "node:path";
import { type AnyContract, offerJsonSchema } from "stillpoint";
import { Budget } from "./budget.ts";
import { EVAL_CONTRACTS } from "./contracts.ts";
import type { PriceTable } from "./prices.ts";
import type { JsonObject } from "./providers/adapter.ts";
import { anthropicFulfiller } from "./providers/anthropic.ts";
import { googleFulfiller } from "./providers/google.ts";
import { openaiFulfiller } from "./providers/openai.ts";
import type { Provider } from "./results.ts";

export { type ProvenOffer, passingJudgment, provenOffer, tempDir } from "./proof.ts";

/**
 * Fake providers for the harness's tests: a fetch that answers each request with the next move
 * of a script, shaped like the provider's documented replies, and records what it was sent. No
 * test reaches the network; the setup file fails any that tries.
 */

export type Move =
  | {
      readonly calls: readonly { readonly name: string; readonly args: unknown }[];
      readonly text?: string;
      readonly usage?: { readonly input: number; readonly output: number };
    }
  | { readonly text: string; readonly stop?: "max_tokens" | "refusal" }
  | { readonly status: number; readonly body: unknown }
  | { readonly throws: string };

export interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

export interface FakeFetch {
  readonly fetch: typeof fetch;
  readonly sent: Sent[];
  /** Moves not yet played. */
  readonly left: () => number;
}

export const FAKE_KEY = "test-key-0123456789abcdef";

/** Plays `moves` in order, one per request, as `provider` would reply. */
export function scriptedFetch(provider: Provider, moves: readonly Move[]): FakeFetch {
  const queue = [...moves];
  const sent: Sent[] = [];
  let calls = 0;
  const fake = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    sent.push({
      url: String(input),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    const move = queue.shift();
    if (move === undefined) throw new Error("The script has no more moves");
    if ("throws" in move) throw new Error(move.throws);
    if ("status" in move) return json(move.status, move.body);
    calls += 1;
    return json(200, reply(provider, move, calls));
  };
  return { fetch: fake as typeof fetch, sent, left: () => queue.length };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function reply(
  provider: Provider,
  move: Exclude<Move, { status: number } | { throws: string }>,
  n: number,
) {
  const calls = "calls" in move ? move.calls : [];
  const usage = ("usage" in move ? move.usage : undefined) ?? { input: 1_000, output: 200 };
  const stop = "stop" in move ? move.stop : undefined;
  const text = move.text;
  switch (provider) {
    case "anthropic":
      return {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [
          { type: "thinking", thinking: "", signature: `signature-${n}` },
          ...(text === undefined ? [] : [{ type: "text", text }]),
          ...calls.map((call, i) => ({
            type: "tool_use",
            id: `toolu_${n}_${i}`,
            name: call.name,
            input: call.args,
          })),
        ],
        stop_reason:
          stop === "refusal"
            ? "refusal"
            : stop === "max_tokens"
              ? "max_tokens"
              : calls.length > 0
                ? "tool_use"
                : "end_turn",
        stop_sequence: null,
        usage: { input_tokens: usage.input, output_tokens: usage.output },
      };
    case "openai":
      return {
        id: `resp_${n}`,
        object: "response",
        status: stop === "max_tokens" ? "incomplete" : "completed",
        incomplete_details: stop === "max_tokens" ? { reason: "max_output_tokens" } : null,
        output: [
          { type: "reasoning", id: `rs_${n}`, summary: [], encrypted_content: `encrypted-${n}` },
          ...(text === undefined
            ? []
            : [
                {
                  type: "message",
                  id: `msg_${n}`,
                  role: "assistant",
                  status: "completed",
                  content:
                    stop === "refusal"
                      ? [{ type: "refusal", refusal: text }]
                      : [{ type: "output_text", text, annotations: [] }],
                },
              ]),
          ...calls.map((call, i) => ({
            type: "function_call",
            id: `fc_${n}_${i}`,
            call_id: `call_${n}_${i}`,
            name: call.name,
            arguments: JSON.stringify(call.args),
            status: "completed",
          })),
        ],
        usage: {
          input_tokens: usage.input,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: usage.output,
          output_tokens_details: { reasoning_tokens: Math.floor(usage.output / 2) },
          total_tokens: usage.input + usage.output,
        },
      };
    case "google":
      return {
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                ...(text === undefined ? [] : [{ text }]),
                ...calls.map((call, i) => ({
                  functionCall: { id: `gc_${n}_${i}`, name: call.name, args: call.args },
                  ...(i === 0 ? { thoughtSignature: `thought-${n}` } : {}),
                })),
              ],
            },
            finishReason:
              stop === "refusal" ? "SAFETY" : stop === "max_tokens" ? "MAX_TOKENS" : "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: usage.input,
          candidatesTokenCount: Math.ceil(usage.output / 2),
          thoughtsTokenCount: Math.floor(usage.output / 2),
          totalTokenCount: usage.input + usage.output,
        },
        modelVersion: "gemini-test",
      };
  }
}

/** Round prices for tests; every test model is in it. */
export const TEST_PRICES: PriceTable = {
  models: {
    "anthropic/claude-test": price(4, 20),
    "openai/gpt-test": price(2, 10),
    "google/gemini-test": price(1, 5),
  },
};

function price(input: number, output: number) {
  return {
    inputUsdPerMTok: input,
    outputUsdPerMTok: output,
    checkedAt: "2026-12-01",
    source: "https://example.com/test-prices",
  };
}

export const TEST_MODELS = {
  anthropic: { model: "claude-test", maxTokens: 2_000, maxTurns: 4, maxRequestBytes: 60_000 },
  openai: { model: "gpt-test", maxTokens: 2_000, maxTurns: 4, maxRequestBytes: 60_000 },
  google: { model: "gemini-test", maxTokens: 2_000, maxTurns: 4, maxRequestBytes: 60_000 },
} as const;

export function testBudget(dir: string, prices: PriceTable = TEST_PRICES): Budget {
  return new Budget({
    log: join(dir, "spend.jsonl"),
    prices: () => prices,
    now: () => "2026-12-01T09:00:00Z",
  });
}

export const CONTRACTS: readonly AnyContract[] = EVAL_CONTRACTS.map((entry) => entry.contract);

export function testDeps(fake: FakeFetch, budget: Budget, key: string | undefined = FAKE_KEY) {
  return { fetch: fake.fetch, apiKey: () => key, budget, contracts: CONTRACTS };
}

/** Each provider's fulfiller, to be built with a test model and test deps. */
export const FULFILLERS = {
  anthropic: anthropicFulfiller,
  openai: openaiFulfiller,
  google: googleFulfiller,
} as const;

/**
 * An offer as Gemini would send it: every map in the offer's JSON Schema given as a list of
 * `{key, value}` entries, the shape `toGeminiSchema` asks for.
 */
export function asGeminiArgs(contract: AnyContract, offer: unknown): unknown {
  return encode(offerJsonSchema(contract) as JsonObject, offer);
}

function encode(schema: JsonObject, value: unknown): unknown {
  const union = (schema.anyOf ?? schema.oneOf) as JsonObject[] | undefined;
  if (union !== undefined) {
    const option = union.find((candidate) => matchesType(candidate, value));
    return option === undefined ? value : encode(option, value);
  }
  if (Array.isArray(value)) {
    const items = schema.items as JsonObject | undefined;
    return items === undefined ? value : value.map((item) => encode(items, item));
  }
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  if (schema.properties === undefined && typeof schema.additionalProperties === "object") {
    const inner = schema.additionalProperties as JsonObject;
    return Object.entries(record).map(([key, item]) => ({ key, value: encode(inner, item) }));
  }
  const properties = (schema.properties ?? {}) as Record<string, JsonObject>;
  return Object.fromEntries(
    Object.entries(record).map(([key, item]) => {
      const inner = properties[key];
      return [key, inner === undefined ? item : encode(inner, item)];
    }),
  );
}

function matchesType(schema: JsonObject, value: unknown): boolean {
  switch (schema.type) {
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "integer":
    case "number":
      return typeof value === "number";
    default:
      return typeof value === schema.type;
  }
}
