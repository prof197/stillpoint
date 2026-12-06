import { committedPromotionFiles, promotionCommand } from "./command.ts";

// Builds each population's promotion case from the committed agent-eval ledgers, with no key:
// exits 1 when the committed report is stale. `--write` rewrites it.
const { output, exitCode } = await promotionCommand(
  await committedPromotionFiles(),
  process.argv.slice(2),
);
console.log(output);
process.exitCode = exitCode;
