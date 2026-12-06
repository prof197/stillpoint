import type { HandlerOptions } from "./create.ts";
import type { Handlers } from "./handlers.ts";

/** The handler `promote`, `keep` and `demote` share. */
export function rungHandlers(_options: HandlerOptions): Partial<Pick<Handlers, "decide">> {
  return {};
}
