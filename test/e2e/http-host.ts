import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { type AnyContract, type MountOptions, mountContractTools, type RunApi } from "stillpoint";

/**
 * An app's own MCP server, with the contract tools mounted beside its tools, served over
 * Streamable HTTP. It answers web-standard Requests, so any HTTP framework can route to it.
 */
export function hostContractTools(
  api: RunApi,
  contracts: readonly AnyContract[],
  options: MountOptions = {},
): (request: Request) => Promise<Response> {
  // One server per session: the contract tools record the client that each session's handshake
  // names, so sessions can't share one.
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();

  function serverForSession(): McpServer {
    const server = new McpServer({ name: "host-app", version: "1.0.0" });
    server.registerTool("app_status", { description: "The app's own tool." }, () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    mountContractTools(server, api, contracts, options);
    return server;
  }

  return async (request) => {
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId !== null) {
      const transport = sessions.get(sessionId);
      return transport?.handleRequest(request) ?? new Response("No such session", { status: 404 });
    }
    // A request without a session must initialize one; the transport refuses anything else.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
      },
      onsessionclosed: (id) => {
        sessions.delete(id);
      },
    });
    await serverForSession().connect(transport);
    return transport.handleRequest(request);
  };
}
