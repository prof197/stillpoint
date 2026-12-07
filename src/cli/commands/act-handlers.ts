import { readFileSync } from "node:fs";
import { ActRefusal, type AnyAct, actsOf, createActRunner, isAct } from "../../acts/index.ts";
import { LedgerRefusal, type StoredEventOf } from "../../ledger/index.ts";
import { type ImportModule, importFromPath } from "../check.ts";
import type { HandlerOptions } from "../create.ts";
import { CommandFailure, type Handlers } from "../handlers.ts";

/**
 * The act commands' handlers. Acts are code, as contracts are, so approving one loads the modules
 * that export it, the way serve loads contracts: the payload is parsed and hashed by the act's
 * own schema, which is what the runner will hash it by when it performs.
 */
export function actHandlers(options: HandlerOptions): Pick<Handlers, "actApprove" | "actShow"> {
  const { openLedger, now, output, importModule = importFromPath } = options;
  const print = (lines: readonly string[]) => {
    for (const line of lines) output.out(line);
  };

  return {
    async actApprove({ db, runId, by, act: name, acts, payload: file, inputs }) {
      if (openLedger === undefined || now === undefined) {
        throw new CommandFailure(["stillpoint act approve isn't available here"]);
      }
      const act = await loadAct(acts, name, importModule);
      const payload = readPayload(file);
      const runner = createActRunner({ ledger: await openLedger(db), now });
      let approval: Awaited<ReturnType<typeof runner.approve>>;
      try {
        approval = await runner.approve(act, { runId, inputs, payload, by });
      } catch (error) {
        if (error instanceof ActRefusal || error instanceof LedgerRefusal) {
          throw new CommandFailure([`${error.message}. Nothing was approved.`]);
        }
        throw error;
      }
      print([
        `${act.name} approved on ${runId} by ${by}, as approval ${approval.seq}.`,
        `  payload  ${approval.payloadHash}`,
        `  inputs   ${approval.inputs.join(", ")}`,
        `It performs once, on this exact payload, under approval ${approval.seq} on ${runId}.`,
      ]);
    },

    async actShow({ db, runId }) {
      if (openLedger === undefined) {
        throw new CommandFailure(["stillpoint act show isn't available here"]);
      }
      const events = await (await openLedger(db)).events(runId);
      if (events.length === 0) throw new CommandFailure([`There's no run ${runId}`]);
      const approved = actsOf(events);
      const lines = [
        approved.length === 0
          ? `${runId} has no act approvals.`
          : `${runId} has ${approved.length} act approval${approved.length === 1 ? "" : "s"}.`,
      ];
      for (const { approval, performed } of approved) {
        const at = events.find((event) => event.seq === approval.seq)?.at ?? "";
        lines.push(
          "",
          `approval ${approval.seq}  ${approval.act}  by ${approval.by.name} at ${at}  ${performed.length === 0 ? "unused" : "used"}`,
          `  payload  ${approval.payloadHash}`,
          `  inputs   ${approval.inputs.join(", ")}`,
          ...performed.map(describePerformed),
        );
      }
      // The runner records an attempt only under an approval it found, so one naming none came
      // from another writer; it is shown rather than dropped.
      const seqs = new Set(approved.map(({ approval }) => approval.seq));
      const stray = events.filter(
        (event): event is StoredEventOf<"act_performed"> =>
          event.type === "act_performed" && !seqs.has(event.approvalSeq),
      );
      if (stray.length > 0) {
        lines.push("", "Attempts under no approval on this run:", ...stray.map(describePerformed));
      }
      print(lines);
    },
  };
}

function describePerformed(event: StoredEventOf<"act_performed">): string {
  const outcome = event.result.ok
    ? `ok${event.result.receipt === undefined ? "" : `, receipt ${JSON.stringify(event.result.receipt)}`}`
    : `failed: ${event.result.error}`;
  return `  performed ${event.seq} at ${event.at}: ${outcome}`;
}

/** The one act named, from every act the modules export. */
async function loadAct(
  modules: readonly string[],
  name: string,
  importModule: ImportModule,
): Promise<AnyAct> {
  const problems: string[] = [];
  const found = new Map<AnyAct, string>();
  const names = new Set<string>();
  for (const module of modules) {
    let exports: Record<string, unknown>;
    try {
      exports = await importModule(module);
    } catch (error) {
      problems.push(`${module}: couldn't import it: ${(error as Error).message}`);
      continue;
    }
    for (const [exportName, value] of Object.entries(exports)) {
      if (!isAct(value)) continue;
      names.add(value.name);
      if (value.name === name && !found.has(value)) found.set(value, `${module}#${exportName}`);
    }
  }
  if (problems.length === 0 && found.size === 0) {
    problems.push(
      names.size === 0
        ? `no act is exported by ${modules.join(", ")}`
        : `no act is named "${name}"; the modules export ${[...names].sort().join(", ")}`,
    );
  }
  // Approvals name an act only by its name, so two acts under one name can't be told apart.
  if (found.size > 1) {
    problems.push(`two acts are named "${name}": ${[...found.values()].join(", ")}`);
  }
  const [act] = found.keys();
  if (problems.length > 0 || act === undefined) throw new CommandFailure(problems);
  return act;
}

function readPayload(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new CommandFailure([`${file}: couldn't read it: ${(error as Error).message}`]);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new CommandFailure([`${file}: isn't JSON: ${(error as Error).message}`]);
  }
}
