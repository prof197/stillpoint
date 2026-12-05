import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AnyContract } from "../contract/index.ts";
import { type OfferInput, type RunApi, RunError } from "../loop/index.ts";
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
 * The SDK parses each call's arguments with the tool's input schema before the handler runs and
 * answers a bad call with a tool error, so handlers see parsed values only. Parsing them again
 * here would run a contract's transforms twice.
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

  const register = (spec: ToolSpec, call: (args: never) => Promise<unknown>) => {
    server.registerTool(
      spec.name,
      { description: spec.description, inputSchema: spec.input, outputSchema: spec.output },
      async (args) => {
        try {
          return success(spec.output.parse(await call(args as never)));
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

    register(tools.startRun, ({ input }: { input: unknown }) => {
      // The client's name and major version split runs into populations, because a client we
      // don't control can change its model and prompt under one name.
      const client = server.server.getClientVersion();
      return api.startRun(contract.name, input, {
        ...(client === undefined ? {} : { client: { name: client.name, version: client.version } }),
        ...(options.label === undefined ? {} : { label: options.label }),
      });
    });

    tools.lookups.forEach((spec, i) => {
      const lookup = contract.lookups[i];
      if (lookup === undefined) throw new Error(`No lookup behind the tool ${spec.name}`);
      register(spec, ({ runId, args }: { runId: string; args: unknown }) =>
        api.lookup(runId, lookup.name, args),
      );
    });

    register(tools.offer, ({ runId, ...offer }: { runId: string } & OfferInput) =>
      api.offer(runId, offer),
    );

    register(tools.submit, ({ runId, mode }: { runId: string; mode: "complete" | "as_is" }) =>
      api.submit(runId, mode),
    );

    register(tools.getRun, ({ runId }: { runId: string }) => api.getRun(runId));
  }
}

function success(value: Record<string, unknown>): CallToolResult {
  return { structuredContent: value, content: [{ type: "text", text: JSON.stringify(value) }] };
}

function failure(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}
