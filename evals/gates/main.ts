import { committedGateFiles, gatesCommand } from "./command.ts";

// Re-judges every committed agent-eval run's first offer under schema only, schema plus
// citations, and full stillpoint, with no key: exits 1 when the committed comparison is stale.
// `--write` rewrites it.
const { output, exitCode } = await gatesCommand(await committedGateFiles(), process.argv.slice(2));
console.log(output);
process.exitCode = exitCode;
