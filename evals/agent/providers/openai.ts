import { z } from "zod";
import { type FillDeps, modelFulfiller } from "../agent.ts";
import {
  type Adapter,
  baseConfigSchema,
  type Json,
  type JsonObject,
  parseArgs,
  type Reply,
} from "./adapter.ts";

/**
 * OpenAI through the Responses API, over plain HTTP. Responses rather than Chat Completions
 * because it's the API OpenAI documents for new work with reasoning models: a reasoning model's
 * reasoning items must go back with the tool outputs that follow them, and Responses carries
 * them as items, encrypted when nothing is stored on the provider's side. Chat Completions has
 * no place for them, so a reasoning model there would start each turn without its reasoning.
 * `store: false` keeps every conversation on this side, like the other two providers, and
 * `max_output_tokens` covers reasoning as well as the reply, so it bounds what a call can bill.
 */

export const openaiConfigSchema = baseConfigSchema.extend({
  /** `reasoning.effort`, when set; the model's default otherwise. */
  reasoningEffort: z.enum(["none", "minimal", "low", "medium", "high", "xhigh"]).optional(),
});
export type OpenAIConfig = z.output<typeof openaiConfigSchema>;

const ENDPOINT = "https://api.openai.com/v1/responses";

const itemSchema = z.looseObject({ type: z.string() }).and(z.json());

const functionCallSchema = z.looseObject({
  type: z.literal("function_call"),
  call_id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.string(),
});

const replySchema = z.looseObject({
  object: z.literal("response"),
  status: z.string(),
  output: z.array(itemSchema),
  incomplete_details: z.looseObject({ reason: z.string().optional() }).nullish(),
  usage: z.looseObject({
    // Cached input is billed for less; counting it at the full price overstates, never under.
    input_tokens: z.number().int().nonnegative(),
    // Reasoning tokens are part of output_tokens.
    output_tokens: z.number().int().nonnegative(),
  }),
});

const errorSchema = z.looseObject({
  error: z.looseObject({
    message: z.string(),
    type: z.string().nullish(),
    code: z.json().optional(),
  }),
});

const refusalPart = z.looseObject({ type: z.literal("refusal") });

export const openaiAdapter: Adapter<OpenAIConfig> = {
  provider: "openai",
  keyVariable: "OPENAI_API_KEY",

  request(config, key, system, tools, turns) {
    const input = turns.flatMap((turn): Json[] => {
      if (turn.kind === "user") return [{ role: "user", content: turn.text }];
      if (turn.kind === "model") return Array.isArray(turn.raw) ? turn.raw : [];
      return turn.results.map((result) => ({
        type: "function_call_output",
        call_id: result.callId,
        // The output is a string with no error flag, so an error says so in words.
        output: result.isError ? `Error: ${result.output}` : result.output,
      }));
    });
    const body: JsonObject = {
      model: config.model,
      instructions: system,
      input,
      tools: tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        // The offer's schema has maps and optional keys that strict mode can't express, and
        // Responses would otherwise try to make it strict.
        strict: false,
      })),
      tool_choice: "auto",
      max_output_tokens: config.maxTokens,
      store: false,
      include: ["reasoning.encrypted_content"],
    };
    if (config.reasoningEffort !== undefined) {
      body.reasoning = { effort: config.reasoningEffort };
    }
    return { url: ENDPOINT, headers: { authorization: `Bearer ${key}` }, body };
  },

  parse(body): Reply {
    const reply = replySchema.parse(body);
    const calls = reply.output
      .filter((item) => item.type === "function_call")
      .map((item) => {
        const call = functionCallSchema.parse(item);
        return { id: call.call_id, name: call.name, args: parseArgs(call.arguments) };
      });
    const refused = reply.output.some(
      (item) =>
        item.type === "message" &&
        z
          .looseObject({ content: z.array(z.unknown()) })
          .safeParse(item)
          .data?.content.some((part) => refusalPart.safeParse(part).success) === true,
    );
    const reason = reply.incomplete_details?.reason;
    const stop =
      calls.length > 0
        ? "tool_calls"
        : refused || reason === "content_filter"
          ? "refused"
          : reason === "max_output_tokens"
            ? "max_tokens"
            : "done";
    return {
      raw: reply.output,
      calls,
      stop,
      usage: {
        inputTokens: reply.usage.input_tokens,
        outputTokens: reply.usage.output_tokens,
      },
    };
  },

  errorMessage(body) {
    const parsed = errorSchema.safeParse(body);
    if (!parsed.success) return undefined;
    const { type, message } = parsed.data.error;
    return type ? `${type}: ${message}` : message;
  },

  outputBound: (config) => config.maxTokens,
};

export function openaiFulfiller(config: OpenAIConfig, deps: FillDeps) {
  return modelFulfiller({
    name: "openai_agent",
    version: 2,
    source: import.meta.url,
    config: openaiConfigSchema.parse(config),
    adapter: openaiAdapter,
    deps,
  });
}
