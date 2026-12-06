import type { HandlerOptions } from "./create.ts";
import type { Handlers } from "./handlers.ts";

/** The `promote show` command's handler. */
export function caseHandlers(_options: HandlerOptions): Partial<Pick<Handlers, "promoteShow">> {
  return {};
}
