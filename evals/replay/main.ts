import { committedFiles, replayCommand } from "./command.ts";

// Replays the committed agent-eval runs under the current checks, with no key: exits 1 when a
// case moved, a result and the ledgers don't line up, or the table in outcomes is stale. `--write`
// records the current scores and rebuilds the table, after a deliberate check change.
const { output, exitCode } = await replayCommand(await committedFiles(), process.argv.slice(2));
console.log(output);
process.exitCode = exitCode;
