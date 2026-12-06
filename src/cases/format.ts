import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type LabeledCase, labeledCaseSchema, personSchema } from "../ledger/index.ts";

/**
 * The files `evals export` writes next to each contract, and the agent-eval inputs drawn from
 * them. Every format here is JSON parsed with Zod on the way in, like every other file format.
 */

const at = z.iso.datetime({ offset: true });
const note = z.string().min(1).optional();
const values = z.record(z.string(), z.json());

/**
 * Where a person filed a correction from the eval backlog. A check eval names the check that
 * should have caught it, which the case then stays with as its regression test; an agent eval
 * says the checks were fine and the agent was wrong; "can't be checked" names the fields that
 * stay listed as unchecked.
 */
export const filingSchema = z.discriminatedUnion("as", [
  z.strictObject({
    as: z.literal("check_eval"),
    check: z.string().min(1),
    by: personSchema,
    at,
    note,
  }),
  z.strictObject({ as: z.literal("agent_eval"), by: personSchema, at, note }),
  z.strictObject({
    as: z.literal("cant_check"),
    fields: z.array(z.string().min(1)).min(1),
    by: personSchema,
    at,
    note,
  }),
]);
export type Filing = z.output<typeof filingSchema>;

/**
 * One exported case: the labeled case as the ledger derives it, and, once a person has filed a
 * correction, where it went. Export rewrites `case` from the ledger and keeps `filing`, so
 * exporting again never loses a person's decision.
 */
export const caseFileSchema = z.strictObject({
  case: labeledCaseSchema,
  filing: filingSchema.optional(),
});
export type CaseFile = z.output<typeof caseFileSchema>;

/** A case's file name in its contract's cases folder: the run id, then the review's seq. */
export function caseFileName(labeled: Pick<LabeledCase, "runId" | "reviewSeq">): string {
  return `${labeled.runId}.${labeled.reviewSeq}.json`;
}

/**
 * A corrected case waits in the eval backlog until a person files it: a correction that
 * changed at least one field and has no filing yet.
 */
export function isWaiting(file: CaseFile): boolean {
  return (
    file.filing === undefined &&
    file.case.action === "correct" &&
    file.case.changedFields.length > 0
  );
}

/**
 * How a scored list's items are paired with the right items, when their order isn't scored.
 * `part`: an item pairs with a right item holding the same value for that part, as an invoice
 * line by its description. `cited`: an item pairs with a right item when that part's citation
 * points into one of the places the right item names in `at`, in the source a call to `lookup`
 * returned, and the cited place holds the part's value; a meeting's action item pairs with the
 * transcript lines a person labeled by its quote. Paired items are then compared on their
 * scored parts, and an item left unpaired on either side makes the list wrong.
 */
export const listMatchSchema = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("part"), part: z.string().min(1) }),
  z.strictObject({ by: z.literal("cited"), part: z.string().min(1), lookup: z.string().min(1) }),
]);
export type ListMatch = z.output<typeof listMatchSchema>;

/**
 * One agent-eval input: a contract's run input and the values known to be right for it.
 * `right` holds the fields scored exactly; a field it leaves out, such as a letter, is free
 * text that no one can know word for word, so it's unscored: neither right nor wrong.
 * `unscoredParts` does the same for parts of a scored list's items, as `items.task`, whose
 * items are then compared on their other parts, in any order, and `match` says how a list's
 * items pair with the right ones when their order isn't scored. Inputs are hand-written or
 * computed from an example's data at first, then drawn from cases a person approved or filed as
 * agent evals.
 */
export const agentEvalInputSchema = z.strictObject({
  contract: z.string().min(1),
  /** Names the input in its contract's inputs folder and in the results table. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a name that can be a file name"),
  input: z.json(),
  right: values,
  unscoredParts: z
    .array(z.string().regex(/^[^.]+\.[^.]+$/, "a list field and one of its parts"))
    .optional(),
  /** How each named list's items pair with the right ones; see `listMatchSchema`. */
  match: z.record(z.string(), listMatchSchema).optional(),
  from: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("hand_written") }),
    /**
     * Right values computed from the example's data by a module that exports
     * `rightValues(input)`, named by its path from the repository root, so a test can hold the
     * file to what the module returns and no value is copied by hand.
     */
    z.strictObject({ kind: z.literal("computed"), by: z.string().min(1) }),
    z.strictObject({
      kind: z.literal("case"),
      runId: z.string().min(1),
      reviewSeq: z.number().int().positive(),
    }),
  ]),
});
export type AgentEvalInput = z.output<typeof agentEvalInputSchema>;

/**
 * Every case file in a cases folder, in case-name order; none when the folder doesn't exist
 * yet. A file that doesn't parse, or whose name isn't its case's, is refused with its path.
 */
export function readCaseFiles(dir: string): CaseFile[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      let parsed: ReturnType<typeof caseFileSchema.safeParse>;
      try {
        parsed = caseFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
      } catch {
        throw new Error(`${path}: not JSON`);
      }
      if (!parsed.success) throw new Error(`${path}: not a case file: ${parsed.error.message}`);
      if (caseFileName(parsed.data.case) !== name) {
        throw new Error(`${path}: holds case ${caseFileName(parsed.data.case)}, not its name's`);
      }
      return parsed.data;
    });
}
