import type { HandlerOptions } from "./create.ts";
import { type Handlers, UNBUILT } from "./handlers.ts";

/** The evals commands' handlers: export, backlog and file. */
export function evalsHandlers(
  _options: HandlerOptions,
): Pick<Handlers, "evalsExport" | "evalsBacklog" | "evalsFile"> {
  return {
    evalsExport: UNBUILT.evalsExport,
    evalsBacklog: UNBUILT.evalsBacklog,
    evalsFile: UNBUILT.evalsFile,
  };
}
