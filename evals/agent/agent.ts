import {
  type AnyContract,
  type Attempt,
  defineFulfiller,
  type FulfillContext,
  type OfferInput,
  offerJsonSchema,
  RunError,
  type StartedRun,
} from "stillpoint";
import { z } from "zod";
import type { Budget } from "./budget.ts";
import type {
  Adapter,
  BaseConfig,
  Json,
  JsonObject,
  Reply,
  ToolCall,
  ToolResult,
  ToolSpec,
  Turn,
} from "./providers/adapter.ts";
import { isRetryableStatus, ProviderError } from "./redact.ts";

/**
 * The tool loop every provider's fulfiller runs: the contract's lookups and a final
 * `submit_offer` are the model's tools, and each attempt is a bounded number of model calls
 * that ends when the model submits an offer. Every call goes through the budget first, so a call
 * that could pass the cap is never sent.
 */

export const SUBMIT_TOOL = "submit_offer";

/** What a provider's fulfiller runs on, injected so tests never reach the network. */
export interface FillDeps {
  readonly fetch: typeof fetch;
  /** Read at each call, never stored: the key exists only for the request that carries it. */
  readonly apiKey: () => string | undefined;
  readonly budget: Budget;
  /** The contracts the fulfiller can fill; it finds the run's by name and version. */
  readonly contracts: readonly AnyContract[];
}

/**
 * The model produced no offer within the attempt's bounds: it ran out of calls, outgrew the
 * request size, or refused. Like an offer the loop refuses, that's the agent's own work failing.
 */
export class NoOfferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoOfferError";
  }
}

/** One request's timeout; a call still running after it is a provider failure. */
const CALL_TIMEOUT_MS = 10 * 60 * 1000;

interface Conversation {
  readonly turns: Turn[];
  /** Results for the other calls in the turn that submitted, sent back with its outcome. */
  readonly pending: readonly ToolResult[];
  readonly submitCall: ToolCall;
}

export function modelFulfiller<C extends BaseConfig>(options: {
  readonly name: string;
  readonly version: number;
  readonly source: string;
  readonly config: C;
  readonly adapter: Adapter<C>;
  readonly deps: FillDeps;
}) {
  const { adapter, deps } = options;
  // Each run's conversation, so a retry continues where the blocked offer left off and the
  // model keeps what its lookups returned. Keyed by run id; runs never share one.
  const conversations = new Map<string, Conversation>();
  return defineFulfiller<unknown, C>({
    name: options.name,
    version: options.version,
    source: options.source,
    config: options.config,
    fulfill: (context) => fill(context, adapter, deps, conversations),
  });
}

async function fill<C extends BaseConfig>(
  context: FulfillContext<unknown, C>,
  adapter: Adapter<C>,
  deps: FillDeps,
  conversations: Map<string, Conversation>,
): Promise<OfferInput> {
  const { run, config } = context;
  const contract = contractOf(deps.contracts, run);
  const tools = toolsOf(contract);
  const system = systemPrompt(contract, run);

  const earlier = conversations.get(run.runId);
  const turns: Turn[] = earlier === undefined ? [] : [...earlier.turns];
  if (earlier !== undefined && context.previous !== undefined) {
    turns.push({
      kind: "results",
      results: [
        ...earlier.pending,
        {
          callId: earlier.submitCall.id,
          name: SUBMIT_TOOL,
          output: feedback(context.previous),
          isError: true,
        },
      ],
    });
  } else {
    turns.push({ kind: "user", text: firstMessage(run, context.input, context.previous) });
  }

  for (let call = 1; call <= config.maxTurns; call++) {
    const reply = await callModel(adapter, config, deps, run.runId, system, tools, turns);
    turns.push({ kind: "model", raw: reply.raw, calls: reply.calls });
    if (reply.stop === "refused") throw new NoOfferError("the model refused the request");

    if (reply.calls.length === 0) {
      turns.push({
        kind: "user",
        text:
          reply.stop === "malformed_call"
            ? `Your last tool call was malformed. Call a tool again with arguments that match its schema; finish with ${SUBMIT_TOOL}.`
            : reply.stop === "max_tokens"
              ? `Your reply was cut off at the output limit. Be briefer, and finish by calling ${SUBMIT_TOOL}.`
              : `Finish by calling ${SUBMIT_TOOL} with your offer.`,
      });
      continue;
    }

    const results: ToolResult[] = [];
    let submitted: ToolCall | undefined;
    for (const toolCall of reply.calls) {
      if (toolCall.name === SUBMIT_TOOL && submitted === undefined && reply.stop !== "max_tokens") {
        submitted = toolCall;
        continue;
      }
      results.push(await runTool(context, adapter, tools, toolCall, reply));
    }
    if (submitted !== undefined) {
      const args = decode(adapter, tools, submitted);
      if (isObject(args)) {
        conversations.set(run.runId, { turns, pending: results, submitCall: submitted });
        // Sent to the loop as it came: the loop parses and judges it, and a refusal is the
        // agent's to own, recorded in the ledger like any other.
        return args as OfferInput;
      }
      results.push({
        callId: submitted.id,
        name: SUBMIT_TOOL,
        output: "The arguments must be a JSON object with values and citations.",
        isError: true,
      });
    }
    turns.push({ kind: "results", results });
  }
  throw new NoOfferError(`no offer within ${config.maxTurns} model calls`);
}

async function runTool<C extends BaseConfig>(
  context: FulfillContext<unknown, C>,
  adapter: Adapter<C>,
  tools: readonly ToolSpec[],
  call: ToolCall,
  reply: Reply,
): Promise<ToolResult> {
  const fail = (output: string): ToolResult => ({
    callId: call.id,
    name: call.name,
    output,
    isError: true,
  });
  if (reply.stop === "max_tokens") {
    return fail(
      "The reply was cut off at the output limit, so this call may be incomplete; make it again.",
    );
  }
  if (call.name === SUBMIT_TOOL) return fail(`Call ${SUBMIT_TOOL} once per reply.`);
  if (!tools.some((tool) => tool.name === call.name))
    return fail(`There is no tool "${call.name}".`);
  try {
    const found = await context.lookup(call.name, decode(adapter, tools, call));
    return {
      callId: call.id,
      name: call.name,
      output: JSON.stringify({ sourceId: found.sourceId, result: found.result }),
      isError: false,
    };
  } catch (error) {
    // The loop's own refusals (bad arguments, a lookup that failed) are the model's to see and
    // fix; anything else is the harness's failure, not the agent's.
    if (error instanceof RunError) return fail(error.message);
    throw error;
  }
}

function decode<C extends BaseConfig>(
  adapter: Adapter<C>,
  tools: readonly ToolSpec[],
  call: ToolCall,
): unknown {
  const tool = tools.find((candidate) => candidate.name === call.name);
  return tool === undefined || adapter.decodeArgs === undefined
    ? call.args
    : adapter.decodeArgs(tool, call.args);
}

/** One model call, held to the budget before it's sent and recorded after. */
async function callModel<C extends BaseConfig>(
  adapter: Adapter<C>,
  config: C,
  deps: FillDeps,
  runId: string,
  system: string,
  tools: readonly ToolSpec[],
  turns: readonly Turn[],
): Promise<Reply> {
  const { provider } = adapter;
  const key = deps.apiKey();
  if (key === undefined || key === "") {
    throw new ProviderError(`${adapter.keyVariable} isn't set`, { retryable: false });
  }
  const secrets = [key];
  const request = adapter.request(config, key, system, tools, turns);
  const body = JSON.stringify(request.body);
  const bodyBytes = Buffer.byteLength(body, "utf8");
  if (bodyBytes > config.maxRequestBytes) {
    throw new NoOfferError(
      `the conversation reached ${bodyBytes} bytes, over the ${config.maxRequestBytes} a request may send`,
    );
  }
  const bound = {
    provider,
    model: config.model,
    bodyBytes,
    outputTokens: adapter.outputBound(config),
  };
  const allowedUsd = deps.budget.allow(bound);
  // When the reply can't say what it used, the call is counted at its worst case.
  const recordWorst = () => {
    const worst = deps.budget.worstCase(bound);
    deps.budget.record({
      provider,
      model: config.model,
      runId,
      inputTokens: worst.inputTokens,
      outputTokens: worst.outputTokens,
    });
  };

  let status: number;
  let text: string;
  try {
    const response = await deps.fetch(request.url, {
      method: "POST",
      headers: { ...request.headers, "content-type": "application/json" },
      body,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    recordWorst();
    const why = error instanceof Error ? error.message : String(error);
    throw new ProviderError(`${provider}: the request failed: ${why}`, {
      secrets,
      retryable: true,
    });
  }

  const parsed = parseJson(text);
  if (status < 200 || status >= 300) {
    // Error replies aren't billed, so nothing is recorded.
    const message = adapter.errorMessage(parsed) ?? text.slice(0, 300);
    throw new ProviderError(`${provider}: HTTP ${status}: ${message}`, {
      secrets,
      retryable: isRetryableStatus(status),
    });
  }
  let reply: Reply;
  try {
    reply = adapter.parse(parsed);
  } catch (error) {
    recordWorst();
    const why = error instanceof z.ZodError ? z.prettifyError(error) : String(error);
    throw new ProviderError(`${provider}: a reply that doesn't match the API: ${why}`, {
      secrets,
      retryable: true,
    });
  }
  deps.budget.record({
    provider,
    model: config.model,
    runId,
    inputTokens: reply.usage.inputTokens,
    outputTokens: reply.usage.outputTokens,
    allowedUsd,
  });
  return reply;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function contractOf(contracts: readonly AnyContract[], run: StartedRun): AnyContract {
  const found = contracts.find(
    (contract) => contract.name === run.contract.name && contract.version === run.contract.version,
  );
  if (found === undefined) {
    throw new Error(
      `This fulfiller can't fill ${run.contract.name} version ${run.contract.version}`,
    );
  }
  return found;
}

/** The model's tools: each lookup with its own arguments, and the offer. */
export function toolsOf(contract: AnyContract): ToolSpec[] {
  const lookups = contract.lookups.map((lookup) => {
    if (lookup.name === SUBMIT_TOOL) throw new Error(`A lookup can't be named ${SUBMIT_TOOL}`);
    return {
      name: lookup.name,
      description: `${lookup.description} The result comes with a sourceId to cite.`,
      parameters: schemaObject(z.toJSONSchema(lookup.input, { io: "input" })),
    };
  });
  return [
    ...lookups,
    {
      name: SUBMIT_TOOL,
      description:
        "Offer the contract's values with their citations and submit them. Call it once, when every field is filled.",
      parameters: schemaObject(offerJsonSchema(contract)),
    },
  ];
}

function schemaObject(schema: unknown): JsonObject {
  const { $schema: _, ...rest } = schema as JsonObject;
  return rest;
}

const SEVERITY_MEANS = {
  blocker: "a blocker sends the offer back to you",
  flag: "a flag sends the work to a person",
  info: "info is only recorded",
} as const;

/** The system prompt: the contract, its fields and its checks, from the run and the contract. */
export function systemPrompt(contract: AnyContract, run: StartedRun): string {
  const field = (name: string, kind: string, description: string | undefined, indent = "") =>
    `${indent}- ${name} (${kind})${description === undefined ? "" : `: ${description}`}`;
  const fields = run.fields.flatMap((entry) => [
    field(entry.name, entry.kind === "list" ? "list" : entry.kind, entry.description),
    ...(entry.parts ?? []).map((part) =>
      field(`${entry.name}.<index>.${part.name}`, part.kind, part.description, "  "),
    ),
  ]);
  const described = new Map(contract.checks.map((check) => [check.id, check.description]));
  const checks = run.checks.map((check) => {
    const description = described.get(check.id);
    return `- ${check.id} (${check.severity}; covers ${check.covers.join(", ")})${description === undefined ? "" : `: ${description}`}`;
  });
  return [
    `You fill one work contract, "${run.contract.name}" version ${run.contract.version}: ${contract.description}`,
    "",
    'Use the lookup tools to gather what you need. Each lookup result comes with a sourceId. When every field is filled, call submit_offer once with {"values": {...}, "citations": {...}}.',
    "",
    "Fields:",
    ...fields,
    "",
    'Citations are keyed by the value\'s path: a field\'s name, or <field>.<index>.<part> for a part of a list item. Each is a list of {"source": "<sourceId>", "at": "<path>"}, where the path starts inside the lookup\'s result: "donorName", not "result.donorName".',
    '- An extracted value is copied exactly from a lookup result and cited at the place it was copied from, such as {"source": "get_estimate-1", "at": "lines.2.quantity"}. Numbers must equal the cited value; text must appear in it as whole words.',
    '- A derived value is worked out from sources and cites the sources it comes from, such as {"source": "get_estimate-1"}.',
    "",
    `Checks (${Object.values(SEVERITY_MEANS).join("; ")}):`,
    ...checks,
    "- cites_recorded_source (blocker): every citation names a source this run recorded.",
    "- extracted_matches_source (blocker): every extracted value matches what it cites.",
    "- derived_has_citation (flag): every derived value cites a source.",
    ...(run.unchecked.length > 0
      ? ["", `No check covers ${run.unchecked.join(", ")}: get them right without a check's help.`]
      : []),
    "",
    `If an offer is blocked you'll be told why and may revise it, up to ${run.blockedSubmitLimit} blocked submits.`,
  ].join("\n");
}

/**
 * The body of a run's first model call, as it would be sent, for estimating cost without
 * sending anything. The key travels in a header, so the body doesn't depend on it.
 */
export function firstRequestBytes<C extends BaseConfig>(
  adapter: Adapter<C>,
  config: C,
  contract: AnyContract,
  run: StartedRun,
  input: unknown,
): number {
  const request = adapter.request(config, "", systemPrompt(contract, run), toolsOf(contract), [
    { kind: "user", text: firstMessage(run, input, undefined) },
  ]);
  return Buffer.byteLength(JSON.stringify(request.body), "utf8");
}

function firstMessage(run: StartedRun, input: unknown, previous: Attempt | undefined): string {
  const lines = [`Run ${run.runId}. The input: ${JSON.stringify(input)}`];
  // A retry with no conversation to continue, as after a restart, starts over with the reasons.
  if (previous !== undefined) lines.push("", feedback(previous));
  return lines.join("\n");
}

/** The previous attempt's findings and reasons, as the model is told them. */
export function feedback(previous: Attempt): string {
  const { offerResult, submit } = previous;
  const findings = offerResult.findings.map(
    (finding) =>
      `- ${finding.severity} ${finding.checkId} at ${finding.path.join(", ")}: ${finding.message}`,
  );
  return [
    `The offer was blocked (${submit.blockedSubmits} of ${submit.blockedSubmitLimit} blocked submits).`,
    ...(findings.length > 0 ? ["Findings on the draft:", ...findings] : []),
    ...(offerResult.missing.length > 0
      ? [`Missing fields: ${offerResult.missing.join(", ")}`]
      : []),
    "Why:",
    ...submit.reasons.map((reason) => `- ${reason.message}`),
    `Revise and call ${SUBMIT_TOOL} again. Offers add up: each field you send replaces the draft's, with its citations; fields you leave out keep their values.`,
  ].join("\n");
}

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
