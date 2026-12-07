import { z } from "zod";
import { type AnyContract, dependenciesOf, hashJson } from "../contract/index.ts";
import { offerJsonSchema } from "./offer.ts";

/**
 * What an agent is shown of a contract that could change what it offers: the contract's name,
 * description and input; each field's kind, with each list part's; the offer's JSON Schema,
 * which carries every field's schema and description; and each lookup's name, description and
 * schemas; and, for a contract that has them, its dependencies, which decide the upstream runs
 * an agent names to start one. Every tool an agent sees is rendered from these.
 *
 * The version and the checks are left out on purpose. A version bump that changes only checks,
 * or only refactors, leaves an agent the same contract to fill, so its runs stay comparable and
 * their evidence can carry over through replay; one that changes any part of this view starts
 * the evidence over.
 */
export function agentViewOf(contract: AnyContract): z.core.util.JSONType {
  const dependencies = dependenciesOf(contract);
  return {
    name: contract.name,
    description: contract.description,
    input: z.toJSONSchema(contract.input, { io: "input" }),
    fields: Object.entries(contract.fields).map(([name, field]) =>
      field.kind === "list"
        ? {
            name,
            kind: field.kind,
            parts: Object.entries(field.parts).map(([part, leaf]) => ({
              name: part,
              kind: leaf.kind,
            })),
          }
        : { name, kind: field.kind },
    ),
    offer: offerJsonSchema(contract) as z.core.util.JSONType,
    lookups: contract.lookups.map((lookup) => ({
      name: lookup.name,
      description: lookup.description,
      input: z.toJSONSchema(lookup.input, { io: "input" }),
      output: z.toJSONSchema(lookup.output, { io: "output" }),
    })),
    // Only when declared, so every contract without one keeps the hash its runs recorded.
    ...(dependencies.length > 0 && {
      dependsOn: dependencies.map((dependency) => ({
        ...dependency,
        fields: [...dependency.fields],
      })),
    }),
  } as unknown as z.core.util.JSONType;
}

/** A hash of the agent's view of a contract, recorded with every run of it. */
export function agentViewHash(contract: AnyContract): string {
  return hashJson(agentViewOf(contract));
}
