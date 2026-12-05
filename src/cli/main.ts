import { createHandlers } from "./create.ts";
import { CommandFailure } from "./handlers.ts";
import { buildProgram } from "./program.ts";

// The command's entry point. It isn't exported from the library, so using stillpoint as a
// library never loads the CLI's parser.
const handlers = createHandlers({
  openReview: () => {
    throw new Error("The review commands aren't connected to a ledger yet");
  },
  output: {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  },
});

try {
  await buildProgram(handlers).parseAsync(process.argv);
} catch (error) {
  // A CommandFailure is the person's to act on, one line each; anything else is a fault.
  const lines =
    error instanceof CommandFailure
      ? error.problems
      : [error instanceof Error ? error.message : String(error)];
  for (const line of lines) process.stderr.write(`${line}\n`);
  process.exitCode = 1;
}
