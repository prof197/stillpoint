import { execFile } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

// The real `stillpoint` command as child processes: the server an MCP client starts, and the
// review commands a person runs. Both run from source, as `npm run stillpoint` does.

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

// --conditions=source resolves "stillpoint" in the examples to src/, as the npm script does;
// without it they read dist/, which the package test rebuilds while these processes run.
const CLI = [
  "--conditions=source",
  "--experimental-strip-types",
  "--disable-warning=ExperimentalWarning",
  join(ROOT, "src/cli/main.ts"),
];

/** A tool's structured result, or the text of the tool error the agent would read. */
export type ToolReply =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string };

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolReply>;

export interface Session {
  readonly client: Client;
  readonly call: CallTool;
  /** A call that must succeed; its structured result. */
  readonly expectOk: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  readonly close: () => Promise<void>;
}

export const CLIENT = { name: "e2e-scripted-client", version: "1.0.0" } as const;

/** A scripted client, with no model, connected over any transport. */
export async function connect(
  transport: Transport,
  identity: { readonly name: string; readonly version: string } = CLIENT,
): Promise<Session> {
  const client = new Client(identity);
  await client.connect(transport);
  const call: CallTool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError === true) {
      const text = (result.content as { type: string; text?: string }[])
        .map((part) => part.text ?? "")
        .join("\n");
      return { ok: false, message: text };
    }
    return { ok: true, value: result.structuredContent };
  };
  const expectOk = async (name: string, args: Record<string, unknown>) => {
    const reply = await call(name, args);
    if (!reply.ok) throw new Error(`${name} failed: ${reply.message}`);
    return reply.value;
  };
  return { client, call, expectOk, close: () => client.close() };
}

export interface StdioServer extends Session {
  /** What the server wrote to stderr, where it logs errors the agent sees only as internal. */
  readonly stderr: () => string;
}

/** Starts `stillpoint serve` over the contract modules and connects a client to it over stdio. */
export async function serveOverStdio(options: {
  readonly modules: readonly string[];
  readonly db: string;
  readonly label: string;
  /** The judgment answer cache the server reads. */
  readonly answers?: string;
}): Promise<StdioServer> {
  const answers = options.answers === undefined ? [] : ["--answers", options.answers];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      ...CLI,
      "serve",
      ...options.modules,
      "--db",
      options.db,
      "--label",
      options.label,
      ...answers,
    ],
    cwd: ROOT,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const session = await connect(transport);
  return { ...session, stderr: () => stderr };
}

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs one `stillpoint` command to completion. */
export function runCli(args: readonly string[]): Promise<CliResult> {
  return new Promise((done, fail) => {
    execFile(process.execPath, [...CLI, ...args], { cwd: ROOT }, (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number") fail(error);
      else done({ code: error === null ? 0 : Number(error.code), stdout, stderr });
    });
  });
}
