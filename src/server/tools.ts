import { z } from "zod";
import type { AnyContract, AnyLookup } from "../contract/index.ts";
import {
  offerResultSchema,
  runViewSchema,
  startedRunSchema,
  submitModeSchema,
  submitResultSchema,
} from "../loop/index.ts";
import { offerSchema } from "../schema/index.ts";

/**
 * The MCP tools for one contract, as Zod input and output schemas shared by the server and the
 * scripted client. Inputs and outputs are objects, as MCP requires; a lookup's arguments and a
 * run's input sit under their own key, so they can never collide with `runId`.
 */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodObject;
  readonly output: z.ZodObject;
}

export interface ContractTools {
  readonly startRun: ToolSpec;
  readonly lookups: readonly ToolSpec[];
  readonly offer: ToolSpec;
  readonly submit: ToolSpec;
  readonly getRun: ToolSpec;
}

/** The longest tool name clients reliably accept, and the characters they all allow. */
export const TOOL_NAME_LIMIT = 64;
const TOOL_NAME = /^[A-Za-z0-9_-]+$/;

/** A tool's name: its contract's name, two underscores, then the tool's own name. */
export function toolName(contract: string, tool: string): string {
  const name = `${contract}__${tool}`;
  if (name.length > TOOL_NAME_LIMIT || !TOOL_NAME.test(name)) {
    throw new Error(
      `Tool name "${name}" must be at most ${TOOL_NAME_LIMIT} letters, digits, "_" or "-"; shorten the contract or lookup name`,
    );
  }
  return name;
}

const runId = z.string().min(1).describe("The run id start_run returned.");

export function contractTools(contract: AnyContract): ContractTools {
  const name = (tool: string) => toolName(contract.name, tool);
  const offer = offerSchema(contract);
  return {
    startRun: {
      name: name("start_run"),
      description: `Start a run of ${contract.name}: ${contract.description} Returns the run id, the fields to fill, the checks that judge them and the fields no check covers.`,
      input: z.strictObject({ input: contract.input.describe("The run's input.") }),
      output: startedRunSchema,
    },
    lookups: contract.lookups.map((lookup: AnyLookup) => ({
      name: name(lookup.name),
      description: `${lookup.description} The result is recorded as a source; cite it by the returned sourceId.`,
      input: z.strictObject({ runId, args: lookup.input }),
      output: z.strictObject({ sourceId: z.string().min(1), result: lookup.output }),
    })),
    offer: {
      name: name("offer"),
      description:
        "Offer values for some or all fields, each citing the sources it comes from. Offers add up: a field you send replaces the one you sent before, with its citations. Returns the findings on everything offered so far.",
      input: z.strictObject({
        runId,
        values: offer.shape.values,
        citations: offer.shape.citations,
        supplied: z
          .array(
            z.strictObject({
              id: z.string().min(1).describe("The source id to cite it by."),
              text: z.string().describe("The text, as found."),
            }),
          )
          .default([])
          .describe("Text you found with your own tools, kept as a source in your own words."),
      }),
      output: offerResultSchema,
    },
    submit: {
      name: name("submit"),
      description:
        "Finish the run. `complete` says every field is filled; `as_is` sends it to a person with its gaps. Returns blocked, review or settled with every reason, each with a sentence saying what it means.",
      input: z.strictObject({ runId, mode: submitModeSchema.default("complete") }),
      output: submitResultSchema,
    },
    getRun: {
      name: name("get_run"),
      description: "The run's status and reasons and, once it settles, its settled values.",
      input: z.strictObject({ runId }),
      output: runViewSchema,
    },
  };
}

/**
 * The tools for every contract one server hosts. Contract names must differ, so no two tools
 * share a name.
 */
export function serverTools(contracts: readonly AnyContract[]): readonly ToolSpec[] {
  const seen = new Set<string>();
  return contracts.flatMap((contract) => {
    if (seen.has(contract.name)) {
      throw new Error(`Two contracts are named "${contract.name}"; one server can host only one`);
    }
    seen.add(contract.name);
    const tools = contractTools(contract);
    return [tools.startRun, ...tools.lookups, tools.offer, tools.submit, tools.getRun];
  });
}
