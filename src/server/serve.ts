import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { type AnyContract, STILLPOINT_VERSION } from "../contract/index.ts";
import type { RunApi } from "../loop/index.ts";
import { type MountOptions, mountContractTools } from "./mount.ts";

/** stillpoint's own MCP server, hosting the contracts' tools and nothing else. */
export function createServer(
  api: RunApi,
  contracts: readonly AnyContract[],
  options: MountOptions = {},
): McpServer {
  const server = new McpServer({ name: "stillpoint", version: STILLPOINT_VERSION });
  mountContractTools(server, api, contracts, options);
  return server;
}

export interface StdioOptions extends MountOptions {
  /** Where requests come from; the process's stdin by default. */
  readonly stdin?: Readable;
  /** Where replies go; the process's stdout by default. */
  readonly stdout?: Writable;
  /** Where unexpected errors are logged when no onError is given; stderr by default. */
  readonly stderr?: Writable;
}

/**
 * Builds stillpoint's server and connects it over stdio, which is how `stillpoint serve` runs:
 * the client starts the process and talks over its stdin and stdout. The server keeps serving
 * until stdin closes or the returned server is closed.
 */
export async function serveStdio(
  api: RunApi,
  contracts: readonly AnyContract[],
  options: StdioOptions = {},
): Promise<McpServer> {
  const { stdin, stdout, stderr = process.stderr, onError, ...mount } = options;
  const server = createServer(api, contracts, {
    ...mount,
    // stdout carries the protocol, so the cause of an error the agent only sees as
    // internal_error is logged to stderr, where clients show a server's log.
    onError:
      onError ??
      ((error, tool) => {
        stderr.write(
          `${tool}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
      }),
  });
  await server.connect(new StdioServerTransport(stdin, stdout));
  return server;
}
