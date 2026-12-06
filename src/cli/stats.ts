import type { HandlerOptions } from "./create.ts";
import { type Handlers, UNBUILT } from "./handlers.ts";

/** The stats command's handler. */
export function statsHandlers(_options: HandlerOptions): Pick<Handlers, "stats"> {
  return { stats: UNBUILT.stats };
}
