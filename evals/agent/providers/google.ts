import { z } from "zod";
import { type FillDeps, modelFulfiller } from "../agent.ts";
import {
  type Adapter,
  baseConfigSchema,
  type Json,
  type JsonObject,
  type Reply,
  type Stop,
  type ToolSpec,
  userGroups,
} from "./adapter.ts";
import { toGeminiSchema } from "./gemini-schema.ts";

/**
 * Gemini through `generateContent` with function declarations, over plain HTTP. The key goes in
 * the `x-goog-api-key` header rather than the `key` query parameter the docs also allow, so no
 * URL ever carries it. Parameters are converted to Gemini's Schema subset (gemini-schema.ts),
 * and the model's arguments are decoded back before they reach the offer. The model's content
 * goes back unchanged, thought signatures included.
 */

export const googleConfigSchema = baseConfigSchema.extend({
  /** `thinkingConfig.thinkingLevel`, when set; the model's default otherwise. */
  thinkingLevel: z.enum(["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"]).optional(),
});
export type GoogleConfig = z.output<typeof googleConfigSchema>;

const BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const partSchema = z.looseObject({}).and(z.json());

const functionCallSchema = z.looseObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1),
  args: z.record(z.string(), z.json()).optional(),
});

const replySchema = z.looseObject({
  candidates: z
    .array(
      z.looseObject({
        content: z
          .looseObject({ role: z.string().optional(), parts: z.array(partSchema).optional() })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.looseObject({ blockReason: z.string().optional() }).optional(),
  usageMetadata: z.looseObject({
    promptTokenCount: z.number().int().nonnegative().optional(),
    toolUsePromptTokenCount: z.number().int().nonnegative().optional(),
    candidatesTokenCount: z.number().int().nonnegative().optional(),
    thoughtsTokenCount: z.number().int().nonnegative().optional(),
  }),
});

const errorSchema = z.looseObject({
  error: z.looseObject({
    code: z.number().optional(),
    message: z.string(),
    status: z.string().optional(),
  }),
});

const STOPS: Readonly<Record<string, Stop>> = {
  STOP: "done",
  MAX_TOKENS: "max_tokens",
  MALFORMED_FUNCTION_CALL: "malformed_call",
  UNEXPECTED_TOOL_CALL: "malformed_call",
  SAFETY: "refused",
  RECITATION: "refused",
  BLOCKLIST: "refused",
  PROHIBITED_CONTENT: "refused",
  SPII: "refused",
};

export const googleAdapter: Adapter<GoogleConfig> = {
  provider: "google",
  keyVariable: "GEMINI_API_KEY",

  request(config, key, system, tools, turns) {
    const contents = userGroups(turns).map((group): JsonObject => {
      if (group.kind === "model") return group.turn.raw as JsonObject;
      return {
        role: "user",
        parts: group.turns.flatMap((turn): Json[] => {
          if (turn.kind === "user") return [{ text: turn.text }];
          if (turn.kind !== "results") return [];
          return turn.results.map((result) => ({
            functionResponse: {
              // Ids the harness made up for calls that came without one aren't sent back.
              ...(result.callId.startsWith(MADE_UP) ? {} : { id: result.callId }),
              name: result.name,
              // The response must be an object.
              response: result.isError
                ? { error: result.output }
                : { output: parseJson(result.output) },
            },
          }));
        }),
      };
    });
    return {
      url: `${BASE}/${encodeURIComponent(config.model)}:generateContent`,
      headers: { "x-goog-api-key": key },
      body: {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [
          {
            functionDeclarations: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              parameters: toGeminiSchema(tool.parameters).schema,
            })),
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
        generationConfig: {
          maxOutputTokens: config.maxTokens,
          ...(config.thinkingLevel === undefined
            ? {}
            : { thinkingConfig: { thinkingLevel: config.thinkingLevel } }),
        },
      },
    };
  },

  parse(body): Reply {
    const reply = replySchema.parse(body);
    const usage = reply.usageMetadata;
    const tokens = {
      inputTokens: (usage.promptTokenCount ?? 0) + (usage.toolUsePromptTokenCount ?? 0),
      // Thoughts are billed as output.
      outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
    };
    const candidate = reply.candidates?.[0];
    if (candidate === undefined) {
      // A prompt blocked before any candidate: nothing to send back, and nothing to call.
      return { raw: { role: "model", parts: [] }, calls: [], stop: "refused", usage: tokens };
    }
    const parts = candidate.content?.parts ?? [];
    let made = 0;
    const calls = parts.flatMap((part) => {
      if (!("functionCall" in part)) return [];
      const call = functionCallSchema.parse(part.functionCall);
      made += 1;
      return [{ id: call.id ?? `${MADE_UP}${made}`, name: call.name, args: call.args ?? {} }];
    });
    const stop: Stop =
      calls.length > 0 ? "tool_calls" : (STOPS[candidate.finishReason ?? "STOP"] ?? "done");
    // A model turn with no parts can't be sent back; an empty text part stands in for it.
    const raw: Json = { role: "model", parts: parts.length > 0 ? parts : [{ text: "" }] };
    return { raw, calls, stop, usage: tokens };
  },

  errorMessage(body) {
    const parsed = errorSchema.safeParse(body);
    if (!parsed.success) return undefined;
    const { status, message } = parsed.data.error;
    return status ? `${status}: ${message}` : message;
  },

  // Whether maxOutputTokens counts thinking isn't stated for generateContent, so the bound
  // allows thoughts as long again as the reply.
  outputBound: (config) => 2 * config.maxTokens,

  decodeArgs: (tool: ToolSpec, args: unknown) => toGeminiSchema(tool.parameters).decode(args),
};

const MADE_UP = "harness-call-";

function parseJson(text: string): Json {
  try {
    return JSON.parse(text) as Json;
  } catch {
    return text;
  }
}

export function googleFulfiller(config: GoogleConfig, deps: FillDeps) {
  return modelFulfiller({
    name: "google_agent",
    version: 2,
    source: import.meta.url,
    config: googleConfigSchema.parse(config),
    adapter: googleAdapter,
    deps,
  });
}
