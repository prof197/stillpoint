import { z } from "zod";
import { answersJsonSchema } from "../answers.ts";
import { JUDGMENT_SYSTEM, judgmentPrompt } from "../prompt.ts";
import type { JudgmentProvider, ProviderReply } from "./provider.ts";

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";

const replySchema = z.looseObject({
  type: z.literal("message"),
  content: z.array(z.looseObject({ type: z.string() })),
  stop_reason: z.string().nullable(),
  usage: z.looseObject({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
    cache_creation_input_tokens: z.number().int().nonnegative().nullish(),
    cache_read_input_tokens: z.number().int().nonnegative().nullish(),
  }),
});

const textBlockSchema = z.looseObject({ type: z.literal("text"), text: z.string() });

const errorSchema = z.looseObject({
  type: z.literal("error"),
  error: z.looseObject({ type: z.string(), message: z.string() }),
});

/**
 * Claude through the Messages API, over plain HTTP. The reply is held to the answers' schema by
 * structured output (`output_config.format`), not by a forced tool call: the current models
 * refuse a forced `tool_choice`, and the answers are the reply itself, not an action to take.
 * Thinking and effort are left at the model's defaults, as the agent evals leave them, and
 * `max_tokens` covers thinking as well as the answers, so it bounds what a call can bill.
 */
export const anthropicProvider: JudgmentProvider = {
  provider: "anthropic",
  keyVariable: "ANTHROPIC_API_KEY",

  request(request, { maxTokens }) {
    return {
      url: ENDPOINT,
      headers: { "content-type": "application/json", "anthropic-version": API_VERSION },
      body: {
        model: request.model.id,
        max_tokens: maxTokens,
        system: JUDGMENT_SYSTEM,
        messages: [{ role: "user", content: judgmentPrompt(request) }],
        output_config: {
          format: { type: "json_schema", schema: answersJsonSchema(request.questions) },
        },
      },
    };
  },

  authHeaders: (key) => ({ "x-api-key": key }),

  parse(body): ProviderReply {
    const reply = replySchema.parse(body);
    const { usage } = reply;
    const billed = {
      // No request sets cache_control, so the cache counts should be zero; any there are still
      // input the call was billed for.
      inputTokens:
        usage.input_tokens +
        (usage.cache_creation_input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0),
      outputTokens: usage.output_tokens,
    };
    const fail = (error: string): ProviderReply => ({
      usage: billed,
      answers: { ok: false, error },
    });
    if (reply.stop_reason === "refusal") return fail("The model declined to answer");
    if (reply.stop_reason === "max_tokens") {
      return fail("The reply reached its max tokens before the answers were complete");
    }
    // Thinking blocks come first and are skipped; the answers are the text.
    const text = reply.content
      .flatMap((block) => {
        const parsed = textBlockSchema.safeParse(block);
        return parsed.success ? [parsed.data.text] : [];
      })
      .join("");
    if (text.trim() === "") return fail("The reply holds no answers");
    try {
      return { usage: billed, answers: { ok: true, value: JSON.parse(text) } };
    } catch {
      return fail("The reply's answers aren't JSON");
    }
  },

  errorMessage(body) {
    const parsed = errorSchema.safeParse(body);
    return parsed.success ? `${parsed.data.error.type}: ${parsed.data.error.message}` : undefined;
  },
};
