import { UNBUILT } from "./handlers.ts";
import { buildProgram } from "./program.ts";

// The command's entry point. It isn't exported from the library, so using stillpoint as a
// library never loads the CLI's parser.
await buildProgram(UNBUILT).parseAsync(process.argv);
