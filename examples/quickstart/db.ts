import { readFileSync } from "node:fs";
import { z } from "zod";

// Stands in for your own data access. The records are synthetic, kept in JSON and read at
// runtime, so editing them changes no fingerprint.

export const Proposal = z.object({ clientId: z.string(), subtotalCents: z.number().int() });
export const Client = z.object({ taxIncluded: z.boolean() });

function records<S extends z.ZodType>(file: string, schema: S): Record<string, z.output<S>> {
  const text = readFileSync(new URL(`./data/${file}`, import.meta.url), "utf8");
  return z.record(z.string(), schema).parse(JSON.parse(text));
}

const proposals = records("proposals.json", Proposal);
const clients = records("clients.json", Client);

function find<T>(kind: string, table: Record<string, T>, id: string): T {
  const found = table[id];
  if (found === undefined) throw new Error(`No ${kind} "${id}"`);
  return found;
}

export const db = {
  proposal: async (id: string) => find("proposal", proposals, id),
  client: async (id: string) => find("client", clients, id),
};
