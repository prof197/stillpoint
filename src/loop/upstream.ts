import { z } from "zod";
import { type AnyContract, dependenciesOf, type ResolvedDependency } from "../contract/index.ts";
import type { StoredEvent, UpstreamLink } from "../ledger/index.ts";
import { RunError } from "./api.ts";
import { fillInput, readValues } from "./chain.ts";
import { currentValidation, foldRun, latestOffer } from "./state.ts";

const json = z.json();

const namedSchema = z.record(
  z.string(),
  z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
);

/** The id a downstream run cites an upstream run's values by: its dependency and its place. */
export function upstreamSourceId(dependency: string, index: number): string {
  return `upstream-${dependency}-${index + 1}`;
}

/**
 * The upstream links and the whole input of a run about to start: each upstream run named is
 * read as it stands, from its settlement once it has one, else from its latest draft, and the
 * dependency keys of the caller's input are filled from them. Refuses with `invalid_upstream`
 * what can never fill the input and with `upstream_waiting` what can't fill it yet, so a caller
 * knows whether starting again later can work; `invalid_input` when the caller's own input
 * sets a key stillpoint fills.
 */
export async function resolveUpstream(
  contract: AnyContract,
  input: unknown,
  named: unknown,
  events: (runId: string) => Promise<readonly StoredEvent[]>,
): Promise<{ readonly input: unknown; readonly links: readonly UpstreamLink[] }> {
  const dependencies = dependenciesOf(contract);
  const parsedNamed = namedSchema.safeParse(named ?? {});
  if (!parsedNamed.success) {
    fail(
      "invalid_upstream",
      `The upstream runs must be named by dependency, each a run id or a list of them: ${z.prettifyError(parsedNamed.error)}`,
    );
  }
  const byKey = parsedNamed.data;
  for (const key of Object.keys(byKey)) {
    if (!dependencies.some((dependency) => dependency.key === key)) {
      fail(
        "invalid_upstream",
        dependencies.length === 0
          ? `${contract.name} depends on no other contract, so it takes no upstream runs`
          : `${contract.name} has no dependency "${key}"; it has ${dependencies.map((d) => d.key).join(", ")}`,
      );
    }
  }
  if (dependencies.length === 0) return { input, links: [] };

  // The dependency keys are stillpoint's to fill, so a caller can't hand a downstream run values
  // its upstream runs never offered.
  const own = input ?? {};
  if (typeof own !== "object" || own === null || Array.isArray(own)) {
    fail("invalid_input", `${contract.name}'s input must be an object`);
  }
  for (const { key } of dependencies) {
    if (Object.hasOwn(own, key)) {
      fail(
        "invalid_input",
        `Leave "${key}" out of the input: stillpoint fills it from the upstream runs named for it`,
      );
    }
  }

  const links: UpstreamLink[] = [];
  // A run that can never fill the input is reported ahead of one that can't fill it yet, however
  // they're ordered: starting again later can't help while one of them never will.
  let waiting: RunError | undefined;
  for (const dependency of dependencies) {
    const given = byKey[dependency.key];
    if (given === undefined) {
      fail(
        "invalid_upstream",
        `Name the ${dependency.contract} ${dependency.many ? "runs" : "run"} that fill "${dependency.key}"`,
      );
    }
    const ids = typeof given === "string" ? [given] : given;
    if (!dependency.many && ids.length !== 1) {
      fail(
        "invalid_upstream",
        `"${dependency.key}" takes one ${dependency.contract} run, not ${ids.length}`,
      );
    }
    if (new Set(ids).size !== ids.length) {
      fail("invalid_upstream", `"${dependency.key}" names one run twice`);
    }
    for (const [index, runId] of ids.entries()) {
      try {
        links.push({
          ...(await readUpstream(dependency, runId, await events(runId))),
          sourceId: upstreamSourceId(dependency.key, index),
        });
      } catch (error) {
        if (!(error instanceof RunError && error.code === "upstream_waiting")) throw error;
        waiting ??= error;
      }
    }
  }
  if (waiting !== undefined) throw waiting;

  const filled = fillInput(own as Record<string, unknown>, links, (key) =>
    dependencies.some((dependency) => dependency.key === key && dependency.many),
  );
  const parsed = contract.input.safeParse(filled);
  if (!parsed.success) {
    const keys = new Set(dependencies.map((dependency) => dependency.key));
    const upstream = parsed.error.issues.some((issue: z.core.$ZodIssue) =>
      keys.has(String(issue.path[0])),
    );
    fail(upstream ? "invalid_upstream" : "invalid_input", z.prettifyError(parsed.error));
  }
  const asJson = json.safeParse(filled);
  if (!asJson.success) fail("invalid_input", "The input must be JSON");
  return { input: asJson.data, links };
}

async function readUpstream(
  dependency: ResolvedDependency,
  runId: string,
  events: readonly StoredEvent[],
): Promise<Omit<UpstreamLink, "sourceId">> {
  const state = foldRun(events);
  const named = `${dependency.contract} run "${runId}"`;
  if (state === undefined) fail("invalid_upstream", `There is no run "${runId}"`);
  if (state.start.contract.name !== dependency.contract) {
    fail(
      "invalid_upstream",
      `Run "${runId}" fills ${state.start.contract.name}, but "${dependency.key}" takes ${dependency.contract} runs`,
    );
  }
  const link = (offerSeq: number, values: Readonly<Record<string, unknown>>) => {
    const read = readValues(values, dependency.fields);
    const lacking = dependency.fields.filter((field) => !Object.hasOwn(values, field));
    if (read === undefined) {
      fail("invalid_upstream", `${named} has no value for ${lacking.join(", ")}`);
    }
    return {
      dependency: dependency.key,
      runId,
      offerSeq,
      values: read as UpstreamLink["values"],
      requirePriorSettlement: dependency.requirePriorSettlement,
    };
  };
  if (state.status === "rejected") fail("invalid_upstream", `${named} was rejected`);
  if (state.settled !== undefined) return link(state.settled.offerSeq, state.settled.values);
  if (state.status === "open") {
    fail(
      "upstream_waiting",
      `${named} hasn't submitted an offer with no blockers yet; start again once it has`,
    );
  }
  const offer = latestOffer(state);
  const validation = offer && currentValidation(state, offer);
  if (offer === undefined || validation?.findings.some((f) => f.severity === "blocker")) {
    fail(
      "invalid_upstream",
      `${named} waits for a person with a blocker standing, so it can't fill another run`,
    );
  }
  const read = link(offer.seq, offer.draft.values);
  if (dependency.requirePriorSettlement) {
    fail(
      "upstream_waiting",
      `"${dependency.key}" requires ${named} to settle first, and it waits for review; start again once it settles`,
    );
  }
  return read;
}

function fail(
  code: "invalid_upstream" | "upstream_waiting" | "invalid_input",
  message: string,
): never {
  throw new RunError(code, message);
}
