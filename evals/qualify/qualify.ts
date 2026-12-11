import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Automated,
  canonicalJson,
  defineContract,
  type LabeledCase,
  loadRunFiles,
  MemoryLedger,
  populationKey,
  qualify,
  replayAgain,
  type StoredQualification,
} from "stillpoint";
import { contract } from "../../examples/expense-split/contract.ts";
import { splitter } from "../../examples/expense-split/fulfiller.ts";
import { byCodePoint } from "../load.ts";

const LEDGERS_DIR = fileURLToPath(new URL("../agent/ledgers/", import.meta.url));

/** Who records the qualification: the eval itself, never passing as a person. */
export const QUALIFIER: Automated = { kind: "automated", name: "qualification-eval" };

export interface QualificationResult {
  readonly contract: { readonly name: string; readonly version: number };
  /** Runs in the committed ledgers for the contract, and those that reached a review. */
  readonly runs: number;
  readonly reviewed: number;
  /** Labeled cases of the contract, this version or an earlier one, and those that settled. */
  readonly cases: number;
  readonly settled: number;
  /** The versions the cases were captured under, ascending. */
  readonly capturedUnder: readonly number[];
  /** The fields the contract declares free, compared by the checks rather than value for value. */
  readonly free: readonly string[];
  /** The qualification as the ledger recorded it. */
  readonly qualification: StoredQualification;
  /** The same replay with no field free: the cases each field would have missed. */
  readonly exactMisses: Readonly<Record<string, number>>;
  /**
   * Settled cases whose replayed transfers equal the accepted ones as an unordered set. Reported
   * beside the qualification, never required by it: another valid set of transfers qualifies too.
   */
  readonly transfersAsSet: number;
  /** The ledger rebuilt from the committed runs, with the qualification recorded in it. */
  readonly ledger: MemoryLedger;
}

/**
 * Replays every generated eval of the expense split, the labeled cases in the committed
 * agent-eval ledgers, through plain_splitter, and records the qualification in a ledger
 * rebuilt from those runs. It reads only committed files and calls nothing live.
 */
export async function qualifyExpenseSplit(): Promise<QualificationResult> {
  const ledger = new MemoryLedger();
  const runs = await loadRunFiles(join(LEDGERS_DIR, contract.name), ledger);
  const all = (await ledger.cases()).filter(
    (labeled) =>
      labeled.contract.name === contract.name && labeled.contract.version <= contract.version,
  );
  const reviewed = new Set(all.map((labeled) => labeled.runId)).size;
  // The last instant the ledgers record, so the report is the same on every run.
  const at = (await lastInstant(ledger)) ?? "2026-01-01T00:00:00Z";

  const qualification = await qualify(contract, all, splitter, {
    ledger,
    at,
    by: QUALIFIER,
  });
  // The contract as it would be had it declared no free field.
  const held = defineContract({ ...contract, free: [] });
  const exact = await qualify(held, all, splitter, {
    ledger: new MemoryLedger(),
    at,
    by: QUALIFIER,
  });
  const exactMisses: Record<string, number> = {};
  for (const miss of exact.misses) {
    for (const field of miss.fields) exactMisses[field] = (exactMisses[field] ?? 0) + 1;
  }
  // A case the exact replay reproduced, or missed on other fields only, has the very transfers
  // accepted; one it missed on transfers is replayed again and compared as a set.
  let transfersAsSet = qualification.cases.count - exact.misses.length;
  for (const miss of exact.misses) {
    if (miss.error !== undefined) continue;
    if (!miss.fields.includes("transfers")) {
      transfersAsSet += 1;
      continue;
    }
    const labeled = all.find(
      ({ runId, reviewSeq }) => runId === miss.runId && reviewSeq === miss.reviewSeq,
    );
    if (labeled === undefined) continue;
    const replay = await replayAgain(contract, labeled, splitter);
    if (asSet(replay.draft?.values.transfers) === asSet(labeled.acceptedValues?.transfers)) {
      transfersAsSet += 1;
    }
  }
  return {
    contract: { name: contract.name, version: contract.version },
    runs,
    reviewed,
    cases: all.length,
    settled: all.filter((labeled: LabeledCase) => labeled.acceptedValues !== undefined).length,
    capturedUnder: [...new Set(all.map((labeled) => labeled.contract.version))].sort(
      (a, b) => a - b,
    ),
    free: contract.free ?? [],
    qualification,
    exactMisses,
    transfersAsSet,
    ledger,
  };
}

/** A list's items as canonical JSON in code-point order, so two orders of one set compare equal. */
function asSet(items: unknown): string {
  if (!Array.isArray(items)) return canonicalJson(items);
  return canonicalJson(items.map((item) => canonicalJson(item)).sort(byCodePoint));
}

async function lastInstant(ledger: MemoryLedger): Promise<string | undefined> {
  let last: string | undefined;
  for (const start of await ledger.runs()) {
    for (const event of await ledger.events(start.runId)) {
      if (last === undefined || Date.parse(event.at) > Date.parse(last)) last = event.at;
    }
  }
  return last;
}

/** The committed report: which contract version, how many cases, how many reproduced. */
export function qualificationReport(result: QualificationResult): string {
  const { contract, qualification: q } = result;
  const population = populationKey({ contract, fulfiller: q.fulfiller });
  const missed = q.misses.length;
  const exact = Object.entries(result.exactMisses)
    .sort(([a], [b]) => byCodePoint(a, b))
    .map(([field, count]) => `\`${field}\` on ${count}`);
  const lines = [
    `# Qualification: ${contract.name}`,
    "",
    `Version ${contract.version}. Written by the qualification eval; \`npx vitest run evals -u\` rewrites it.`,
    "",
    `\`${q.fulfiller.name}\` version ${q.fulfiller.version}, plain code with no model, replayed every generated eval of \`${contract.name}\` offline under version ${contract.version}: the labeled cases in the committed agent-eval ledgers (\`evals/agent/ledgers/${contract.name}/\`), captured under ${result.capturedUnder.length === 1 ? "version" : "versions"} ${result.capturedUnder.join(" and ")}, each lookup served the result the case recorded.`,
    "",
    ...table(["Cases replayed", "Reproduced", "Missed"], [q.cases.count, q.reproduced, missed]),
    "",
    `The ledgers hold ${result.runs} runs; ${result.reviewed} reached a review, and the rest never did, so they have no case. Of the ${result.cases} cases, ${result.settled} settled; a rejected case has no accepted values and doesn't count.`,
    "",
    `Every field is held to its accepted value exactly, except those the contract declares free because they have many right answers: ${listOf(result.free)}. A free field counts as reproduced when it is given and no blocker or flag stands at it, from the checks or a judgment. Held exactly, the replay would miss ${exact.length === 0 ? "no case" : exact.join(" and ")} of ${q.cases.count}.`,
    "",
    `The input doesn't determine the transfers, so qualifying doesn't require the accepted ones: a fulfiller that picks another valid set still qualifies. Reported beside it, not required: transfers also equal the accepted ones as an unordered set in ${result.transfersAsSet} of ${q.cases.count}.`,
    "",
    `Recorded for \`${population}\` by ${q.by.kind} \`${q.by.name}\` at ${q.at}, over the case set hashed \`${q.cases.hash}\`.`,
    "",
    "## Misses",
    "",
    ...(missed === 0
      ? [
          "None: the fulfiller reproduced every case, so it qualifies, and its runs start at assist.",
        ]
      : q.misses.map(
          (miss) =>
            `- ${miss.runId} review ${miss.reviewSeq}: ${miss.error ?? `differs at ${miss.fields.join(", ")}`}`,
        )),
  ];
  return `${lines.join("\n")}\n`;
}

/** A one-row table with its columns padded, as a Markdown formatter would leave it. */
function table(header: readonly string[], row: readonly number[]): string[] {
  const cells = row.map(String);
  const widths = header.map((title, i) => Math.max(3, title.length, cells[i]?.length ?? 0));
  const line = (values: readonly string[]) =>
    `| ${values.map((value, i) => value.padEnd(widths[i] ?? 0)).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), line(cells)];
}

function listOf(fields: readonly string[]): string {
  return fields.map((field) => `\`${field}\``).join(", ");
}
