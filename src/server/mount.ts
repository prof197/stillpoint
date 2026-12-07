import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type AnyContract, dependenciesOf } from "../contract/index.ts";
import { type RunApi, RunError } from "../loop/index.ts";
import { contractTools, type ToolSpec } from "./tools.ts";

export interface MountOptions {
  /**
   * Recorded on every run these tools start. It joins the population's key, so runs under one
   * label are measured apart from runs under another.
   */
  readonly label?: string;
  /**
   * Hears every error that isn't a RunError, with the tool it came from. The agent only learns
   * that the call failed, so this is where the cause can be logged.
   */
  readonly onError?: (error: unknown, tool: string) => void;
}

/**
 * Registers every contract's tools on an MCP server the caller owns, so they can sit beside the
 * server's own tools: `start_run`, one tool per lookup, `offer`, `submit` and `get_run`.
 *
 * Each tool advertises its full input schema, field schemas included, so the agent sees the
 * shape the checks enforce. But the SDK is given a schema that lets any object through, and the
 * loop parses what arrives, as it does for the run wrapper: a bad value reaches validation and
 * gets schema findings, and a refused offer or a malformed lookup call is recorded with its
 * error. Were the SDK to refuse them first, the same agent behavior would leave a record on one
 * path and none on the other. Only the call's own wrapping, `runId` and the keys each tool
 * takes, is checked here.
 */
export function mountContractTools(
  server: McpServer,
  api: RunApi,
  contracts: readonly AnyContract[],
  options: MountOptions = {},
): void {
  const seen = new Set<string>();
  for (const contract of contracts) {
    if (seen.has(contract.name)) {
      throw new Error(`Two contracts are named "${contract.name}"; one server can host only one`);
    }
    seen.add(contract.name);
  }

  const register = (spec: ToolSpec, call: (args: Record<string, unknown>) => Promise<unknown>) => {
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        inputSchema: advertised(spec.input),
        outputSchema: spec.output,
      },
      async (args: Record<string, unknown>) => {
        try {
          return success(spec.output.parse(await call(args)));
        } catch (error) {
          if (error instanceof RunError) return failure(`${error.code}: ${error.message}`);
          options.onError?.(error, spec.name);
          // The message of an unexpected error can carry paths, queries or values from the
          // ledger, none of which the agent can act on.
          return failure(`internal_error: ${spec.name} failed unexpectedly`);
        }
      },
    );
  };

  for (const contract of contracts) {
    const tools = contractTools(contract);

    /**
     * The run id, once it names a run of this tool's contract. Run ids are global, so without
     * this one contract's tools would serve another's runs: harmless, since the loop judges a
     * run by its own contract, but a tool named for one contract acting on another's run
     * misleads the agent reading its result.
     */
    const ownRun = async (args: Record<string, unknown>): Promise<string> => {
      const runId = runIdOf(args);
      const { contract: of } = await api.getRun(runId);
      if (of.name !== contract.name) {
        throw new RunError(
          "invalid_call",
          `Run "${runId}" fills ${of.name}, not ${contract.name}; use the ${of.name} tools`,
        );
      }
      return runId;
    };

    const dependent = dependenciesOf(contract).length > 0;
    register(tools.startRun, (args) => {
      only(args, dependent ? ["input", "upstream"] : ["input"]);
      // The client's name and major version split runs into populations, because a client we
      // don't control can change its model and prompt under one name.
      const client = server.server.getClientVersion();
      // The loop parses the upstream runs named, so a malformed one is refused and explained
      // the same way on every path.
      return api.startRun(contract.name, dependent ? (args.input ?? {}) : args.input, {
        ...(client === undefined ? {} : { client: { name: client.name, version: client.version } }),
        ...(options.label === undefined ? {} : { label: options.label }),
        ...(dependent ? { upstream: args.upstream as never } : {}),
      });
    });

    tools.lookups.forEach((spec, i) => {
      const lookup = contract.lookups[i];
      if (lookup === undefined) throw new Error(`No lookup behind the tool ${spec.name}`);
      register(spec, async (args) => {
        only(args, ["runId", "args"]);
        return api.lookup(await ownRun(args), lookup.name, args.args);
      });
    });

    // Everything but the run id is the offer, unknown keys included, so the loop refuses and
    // records an offer the wrapper's fulfiller could have returned just the same.
    register(tools.offer, async ({ runId, ...offer }) =>
      api.offer(await ownRun({ runId }), offer as never),
    );

    register(tools.submit, async (args) => {
      only(args, ["runId", "mode"]);
      return api.submit(await ownRun(args), (args.mode ?? "complete") as never);
    });

    register(tools.getRun, async (args) => {
      only(args, ["runId"]);
      return api.getRun(await ownRun(args));
    });
  }
}

/**
 * A schema the SDK lists as `schema` but that parses any object, leaving the parsing to the
 * loop. The SDK renders a tool's input schema with Zod's JSON Schema output, which takes a
 * schema's metadata over what it would render; the `$schema` key is left to the SDK.
 */
function advertised(schema: z.ZodObject): z.ZodObject {
  const { $schema: _, ...rendered } = z.toJSONSchema(schema, { io: "input" });
  return z.looseObject({}).meta(rendered);
}

function only(args: Record<string, unknown>, keys: readonly string[]): void {
  const extra = Object.keys(args).filter((key) => !keys.includes(key));
  if (extra.length > 0) {
    throw new RunError(
      "invalid_call",
      `This tool takes ${keys.join(" and ")}, not ${extra.map((key) => `"${key}"`).join(", ")}`,
    );
  }
}

function runIdOf(args: Record<string, unknown>): string {
  const { runId } = args;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new RunError("invalid_call", "runId must be the run id start_run returned");
  }
  return runId;
}

function success(value: Record<string, unknown>): CallToolResult {
  return { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
