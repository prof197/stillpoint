import type { SpendLine } from "../agent/budget.ts";
import type { PromotionCases } from "../promotion/cases.ts";
import { percent } from "./measured.ts";

/**
 * Outcomes' account of the committed replay passes: one row per population that has one, read
 * from its case's replay row, and what the passes cost, read from the spend log. Nothing here is
 * pooled with the live runs: the rows are the replays' own.
 */
export function replayBlock(
  { report, cases }: PromotionCases,
  spend: readonly SpendLine[],
): string {
  const rows: string[] = [];
  const at: string[] = [];
  report.populations.forEach((summary, i) => {
    const replay = cases[i]?.replay;
    if (replay === undefined) return;
    at.push(replay.at);
    const scored = replay.clean - replay.waiting;
    rows.push(
      `| ${summary.contract}@${summary.version} | ${summary.provider} | ${summary.model} | ${replay.replayed} | ${replay.notReplayable.length} | ${replay.clean} | ${replay.waiting} | ${replay.agreed} of ${scored} | ${replay.lowerBound === undefined ? "none" : percent(replay.lowerBound)} |`,
    );
  });
  if (rows.length === 0) return "_No replay pass committed yet._";

  // A pass's calls are the stretch of the log from its first start that holds only replay
  // runs' calls, which carry their run's id, and the judgment's calls made between them; the
  // first call of any other kind ends it.
  const first = at.reduce((a, b) => (Date.parse(b) < Date.parse(a) ? b : a));
  const ours = (line: SpendLine) =>
    line.runId.startsWith("replay-") || line.runId.startsWith("judgment-");
  const from = [...spend]
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .filter((line) => Date.parse(line.at) >= Date.parse(first));
  const end = from.findIndex((line) => !ours(line));
  const stretch = end === -1 ? from : from.slice(0, end);
  const agents = stretch.filter((line) => line.runId.startsWith("replay-"));
  const judged = stretch.filter((line) => line.runId.startsWith("judgment-"));
  const usd = (lines: readonly SpendLine[]) =>
    `$${lines.reduce((sum, line) => sum + line.costUsd, 0).toFixed(2)}`;

  return [
    "| Contract | Provider | Model | Replayed | Not replayable | Clean | Waiting for a person | Matched | Lower bound, 95% |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows,
    "",
    `The passes cost ${usd([...agents, ...judged])}: ${usd(agents)} for the agents' calls and ${usd(judged)} for the judgment's, from the committed spend log.`,
  ].join("\n");
}
