import { z } from "zod";
import type { Provider } from "../results.ts";

/**
 * What the tool loop needs from a provider: how to write a request for the conversation so far,
 * and how to read a reply. Each provider's module implements one over its documented HTTP API;
 * the loop itself never sees a provider's wire format.
 */

export type Json = z.output<ReturnType<typeof z.json>>;
export type JsonObject = { [key: string]: Json };

/** A tool the model may call: a contract lookup, or the final offer. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments: an object. */
  readonly parameters: JsonObject;
}

export interface ToolCall {
  /** The provider's id for the call, or one made up when the provider gives none. */
  readonly id: string;
  readonly name: string;
  /** The arguments as parsed JSON, or the raw text when they didn't parse. */
  readonly args: unknown;
}

export interface ToolResult {
  readonly callId: string;
  readonly name: string;
  /** JSON text for a result, or a sentence for an error. */
  readonly output: string;
  readonly isError: boolean;
}

/**
 * The conversation, provider-neutral except for each model turn's `raw` content, which is the
 * provider's own and is sent back unchanged: reasoning blocks and their signatures must return
 * exactly as they came.
 */
export type Turn =
  | { readonly kind: "user"; readonly text: string }
  | { readonly kind: "model"; readonly raw: Json; readonly calls: readonly ToolCall[] }
  | { readonly kind: "results"; readonly results: readonly ToolResult[] };

/** Why a reply ended, mapped from each provider's own reasons. */
export type Stop = "tool_calls" | "done" | "max_tokens" | "refused" | "malformed_call";

export interface Reply {
  /** The model turn's content as the provider will want it back. */
  readonly raw: Json;
  readonly calls: readonly ToolCall[];
  readonly stop: Stop;
  /** Tokens billed for this call, as the reply reports them; output includes reasoning. */
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
}

export interface HttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: JsonObject;
}

/** The settings each provider's fulfiller shares; each adds its own. */
export const baseConfigSchema = z.strictObject({
  model: z.string().min(1),
  /** The most output tokens one call may produce, reasoning included. */
  maxTokens: z.number().int().positive(),
  /** Model calls per attempt before the attempt fails for want of an offer. */
  maxTurns: z.number().int().positive(),
  /**
   * The largest request body the loop sends. It bounds each call's input, and so its worst-case
   * cost; a conversation that outgrows it fails its attempt rather than send more.
   */
  maxRequestBytes: z.number().int().positive(),
});
export type BaseConfig = z.output<typeof baseConfigSchema>;

export interface Adapter<C extends BaseConfig> {
  readonly provider: Provider;
  /** The environment variable the key is read from. */
  readonly keyVariable: string;
  request(
    config: C,
    key: string,
    system: string,
    tools: readonly ToolSpec[],
    turns: readonly Turn[],
  ): HttpRequest;
  /** Reads a successful reply; throws when it doesn't match the documented shape. */
  parse(body: unknown): Reply;
  /** The provider's own message from an error reply's body, if it has one. */
  errorMessage(body: unknown): string | undefined;
  /** The most output tokens one call can be billed for under this config. */
  outputBound(config: C): number;
  /** How a tool call's arguments come back as offer JSON, for providers that reshape them. */
  decodeArgs?(tool: ToolSpec, args: unknown): unknown;
}

/** Consecutive turns that render as one user message, which every provider here prefers. */
export function userGroups(
  turns: readonly Turn[],
): ({ kind: "model"; turn: Extract<Turn, { kind: "model" }> } | { kind: "user"; turns: Turn[] })[] {
  const groups: ReturnType<typeof userGroups> = [];
  for (const turn of turns) {
    if (turn.kind === "model") {
      groups.push({ kind: "model", turn });
      continue;
    }
    const last = groups.at(-1);
    if (last?.kind === "user") last.turns.push(turn);
    else groups.push({ kind: "user", turns: [turn] });
  }
  return groups;
}

/** JSON text parsed, or the text itself when it isn't JSON. */
export function parseArgs(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
