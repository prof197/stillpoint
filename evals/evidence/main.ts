import { evidenceCommand, evidenceOutputs } from "./command.ts";

// Builds the charts, the evidence page and the README's generated blocks from the committed
// eval ledgers and files, with no key: exits 1 when a committed copy is stale. `--write`
// rewrites them.
const { output, exitCode } = await evidenceCommand(await evidenceOutputs(), process.argv.slice(2));
console.log(output);
process.exitCode = exitCode;
