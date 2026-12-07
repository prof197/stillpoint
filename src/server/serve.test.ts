import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { defineContract, extracted, STILLPOINT_VERSION } from "../contract/index.ts";
import type { RunApi, StartedRun } from "../loop/index.ts";
import { serveStdio } from "./serve.ts";

const noteTitle = defineContract({
  name: "note_title",
  version: 1,
  source: import.meta.url,
  description: "A toy title for a note.",
  input: z.object({ note: z.string() }),
  lookups: [],
  fields: { title: extracted(z.string()) },
  checks: [],
});

const started: StartedRun = {
  runId: "run-001",
  contract: { name: "note_title", version: 1 },
  fields: [{ name: "title", kind: "extracted" }],
  checks: [],
  unchecked: ["title"],
  judged: [],
  blockedSubmitLimit: 3,
};

const unused = () => Promise.reject(new Error("not called in this test"));

/** A client's end of the pipes: requests written as lines, replies read back by id. */
function pipes() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buffered = "";
  const replies = new Map<number, unknown>();
  const waiting = new Map<number, (reply: unknown) => void>();
  stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      const reply = z
        .object({ id: z.number() })
        .loose()
        .parse(JSON.parse(buffered.slice(0, newline)));
      buffered = buffered.slice(newline + 1);
      replies.set(reply.id, reply);
      waiting.get(reply.id)?.(reply);
      newline = buffered.indexOf("\n");
    }
  });
  let nextId = 0;
  const request = (method: string, params: object): Promise<unknown> => {
    const id = ++nextId;
    const reply = new Promise((resolve) => waiting.set(id, resolve));
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return reply;
  };
  const notify = (method: string) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method })}\n`);
  return { stdin, stdout, stderr, request, notify };
}

const open: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.close()));
});

describe("serveStdio", () => {
  it("serves the contracts' tools as stillpoint, over the streams it's given", async () => {
    const calls: unknown[][] = [];
    const api: RunApi = {
      startRun: async (...args) => {
        calls.push(args);
        return started;
      },
      lookup: unused,
      offer: unused,
      submit: unused,
      getRun: unused,
    };
    const io = pipes();
    open.push(await serveStdio(api, [noteTitle], { ...io, label: "trial" }));

    expect(
      await io.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "scripted-client", version: "1.0.0" },
      }),
    ).toMatchObject({
      result: { serverInfo: { name: "stillpoint", version: STILLPOINT_VERSION } },
    });
    io.notify("notifications/initialized");

    expect(
      await io.request("tools/call", {
        name: "note_title__start_run",
        arguments: { input: { note: "n" } },
      }),
    ).toMatchObject({ result: { structuredContent: started } });
    expect(calls).toEqual([
      [
        "note_title",
        { note: "n" },
        { client: { name: "scripted-client", version: "1.0.0" }, label: "trial" },
      ],
    ]);
  });

  it("logs an unexpected error's cause to stderr, never to the protocol stream", async () => {
    const api: RunApi = {
      startRun: unused,
      lookup: unused,
      offer: unused,
      submit: unused,
      getRun: () => Promise.reject(new Error("the ledger file is locked")),
    };
    const io = pipes();
    let logged = "";
    io.stderr.on("data", (chunk: Buffer) => {
      logged += chunk.toString("utf8");
    });
    open.push(await serveStdio(api, [noteTitle], io));

    const reply = await io.request("tools/call", {
      name: "note_title__get_run",
      arguments: { runId: "run-001" },
    });
    expect(reply).toMatchObject({ result: { isError: true } });
    expect(JSON.stringify(reply)).not.toContain("locked");
    expect(logged).toMatch(/^note_title__get_run: Error: the ledger file is locked/);
  });
});
