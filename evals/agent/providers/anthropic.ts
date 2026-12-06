import { z } from "zod";
import { type FillDeps, modelFulfiller } from "../agent.ts";
import {
  type Adapter,
  baseConfigSchema,
  type JsonObject,
  type Reply,
  type Stop,
  userGroups,
} from "./adapter.ts";

/**
 * Claude through the Messages API, over plain HTTP. Thinking is left at the model's default and
 * its blocks go back unchanged with every later request, as tool use with thinking requires.
 * `max_tokens` covers thinking as well as the reply, so it bounds what a call can bill.
 */

export const anthropicConfigSchema = baseConfigSchema.extend({
  /** `output_config.effort`, when set; the model's default otherwise. */
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
});
export type AnthropicConfig = z.output<typeof anthropicConfigSchema>;

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";

const toolUseSchema = z.looseObject({
  type: z.literal("tool_use"),
  id: z.string().min(1),
  name: z.string().min(1),
  input: z.json(),
});

const replySchema = z.looseObject({
  type: z.literal("message"),
  role: z.literal("assistant"),
  // Every block is kept as it came, text and thinking included, to go back unchanged; only
  // tool calls are read.
  content: z.array(z.looseObject({ type: z.string() }).and(z.json())),
  stop_reason: z.string().nullable(),
  usage: z.looseObject({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
    cache_read_input_tokens: z.number().int().nonnegative().nullish(),
  }),
});

const errorSchema = z.looseObject({
  type: z.literal("error"),
  error: z.looseObject({ type: z.string(), message: z.string() }),
});

const STOPS: Readonly<Record<string, Stop>> = {
  tool_use: "tool_calls",
  end_turn: "done",
  stop_sequence: "done",
  pause_turn: "done",
  max_tokens: "max_tokens",
  model_context_window_exceeded: "max_tokens",
  refusal: "refused",
};

export const anthropicAdapter: Adapter<AnthropicConfig> = {
  provider: "anthropic",
  keyVariable: "ANTHROPIC_API_KEY",

  request(config, key, system, tools, turns) {
    const messages = userGroups(turns).map((group): JsonObject => {
      if (group.kind === "model") return { role: "assistant", content: group.turn.raw };
      return {
        role: "user",
        content: group.turns.flatMap((turn): JsonObject[] => {
          if (turn.kind === "user") return [{ type: "text", text: turn.text }];
          if (turn.kind !== "results") return [];
          return turn.results.map((result) => ({
            type: "tool_result",
            tool_use_id: result.callId,
            content: result.output,
            is_error: result.isError,
          }));
        }),
      };
    });
    return {
      url: ENDPOINT,
      headers: { "x-api-key": key, "anthropic-version": API_VERSION },
      body: {
        model: config.model,
        max_tokens: config.maxTokens,
        system,
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.parameters,
        })),
        messages,
        ...(config.effort === undefined ? {} : { output_config: { effort: config.effort } }),
      },
    };
  },

  parse(body): Reply {
    const reply = replySchema.parse(body);
    const calls = reply.content
      .filter((block) => block.type === "tool_use")
      .map((block) => {
        const call = toolUseSchema.parse(block);
        return { id: call.id, name: call.name, args: call.input };
      });
    const { usage } = reply;
    return {
      raw: reply.content,
      calls,
      stop: calls.length > 0 ? "tool_calls" : (STOPS[reply.stop_reason ?? ""] ?? "done"),
      usage: {
        // No request sets cache_control, so the cache counts should be zero; any there are
        // still input the call was billed for.
        inputTokens:
          usage.input_tokens +
          (usage.cache_creation_input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0),
        outputTokens: usage.output_tokens,
      },
    };
  },

  errorMessage(body) {
    const parsed = errorSchema.safeParse(body);
    return parsed.success ? `${parsed.data.error.type}: ${parsed.data.error.message}` : undefined;
  },

  outputBound: (config) => config.maxTokens,
};

export function anthropicFulfiller(config: AnthropicConfig, deps: FillDeps) {
  return modelFulfiller({
    name: "anthropic_agent",
    version: 1,
    source: import.meta.url,
    config: anthropicConfigSchema.parse(config),
    adapter: anthropicAdapter,
    deps,
  });
}
