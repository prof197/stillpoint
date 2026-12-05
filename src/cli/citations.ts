import { z } from "zod";
import { CommandFailure } from "./handlers.ts";

/**
 * How `--cite` is written, for the command's help. Commander makes an option repeatable only
 * when a word character comes before the `...`, so the optional `@at` can't be bracketed here;
 * the help says it's optional.
 */
export const CITE_SYNTAX = "<path=source@at...>";

export const CITE_HELP =
  "Where a corrected value comes from: its path, the source id that `review show` lists, and " +
  "optionally @ and the place inside that source (customer=get_order-1@customer). An extracted value " +
  "you correct needs one, as the agent's did; repeat it to cite a value twice.";

/**
 * One `--cite` as written. Paths are field names and list indexes joined by dots, and so are
 * places inside a source, so neither holds the `=` or `@` that separate the parts; a source id
 * is everything between them.
 */
export const citeArgSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*=[^=@]+(@[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*)?$/,
    "expected path=source or path=source@at",
  )
  .transform((arg) => {
    const eq = arg.indexOf("=");
    const [source = "", at] = arg.slice(eq + 1).split("@");
    return { path: arg.slice(0, eq), source, ...(at === undefined ? {} : { at }) };
  });

/** The `--cite` arguments as the review API takes citations: a list per path, in order given. */
export function parseCites(
  args: readonly string[],
): Record<string, { source: string; at?: string }[]> {
  const citations: Record<string, { source: string; at?: string }[]> = {};
  const problems: string[] = [];
  for (const arg of args) {
    const parsed = citeArgSchema.safeParse(arg);
    if (!parsed.success) {
      problems.push(`--cite ${arg}: ${parsed.error.issues[0]?.message ?? "malformed"}`);
      continue;
    }
    const { path, ...citation } = parsed.data;
    citations[path] = [...(citations[path] ?? []), citation];
  }
  if (problems.length > 0) throw new CommandFailure(problems);
  return citations;
}
