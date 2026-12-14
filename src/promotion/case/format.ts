import { formatAgreement, formatAnswer, formatRate } from "../../stats/index.ts";
import { CONFIDENCE } from "./bound.ts";
import type { AgreementRow, PromotionCase } from "./types.ts";

const KIND = { person: "people", automated: "automated" } as const;

/**
 * The case as lines for the terminal, in the order it's read: the lead, the line saying what it
 * rests on, the runs replay moved, the fields auto would settle unread, then the detail.
 */
export function formatCase(shown: PromotionCase): string[] {
  const lines: string[] = [
    `Promotion case for ${shown.population}`,
    `${shown.contract.name} version ${shown.contract.version}, at ${shown.rung}, read at ${shown.readAt}`,
    "",
    ...shown.agreement.map((row) => lead(row)),
    shown.carryover.line,
    ...qualificationLines(shown.qualification),
    ...replayLines(shown.replay),
    "",
  ];

  if (shown.moved.length === 0) lines.push("Moved by replay: none");
  else {
    lines.push("Moved by replay:");
    for (const run of shown.moved) {
      const why = [
        ...run.findings.map(
          (finding) => `${finding.severity} ${finding.checkId} at ${finding.path.join(", ")}`,
        ),
        ...run.missing.map((field) => `missing ${field}`),
      ];
      lines.push(
        `  ${run.runId} (version ${run.version}): was ${run.was}, now ${run.now}${why.length === 0 ? "" : `: ${why.join("; ")}`}`,
      );
    }
  }
  lines.push("");

  if (shown.upstreamOut !== undefined) {
    if (shown.upstreamOut.length === 0) {
      lines.push("Left out for their upstream runs: none", "");
    } else {
      lines.push(
        "Left out for their upstream runs, since their agent worked from values that never stood:",
      );
      for (const run of shown.upstreamOut) {
        const why = run.upstream.map((miss) =>
          miss.why === "changed"
            ? `${miss.fields.join(", ")} of ${miss.runId} (${miss.dependency}) changed before settling`
            : `${miss.runId} (${miss.dependency}) ${miss.why === "rejected" ? "was rejected" : "hasn't settled"}`,
        );
        lines.push(`  ${run.runId}: ${why.join("; ")}`);
      }
      lines.push("");
    }
  }

  const unjudged = shown.unread.unjudged.filter((entry) => entry.fields.length > 0);
  const unmeasured = shown.unread.unmeasured ?? [];
  if (shown.unread.unchecked.length === 0 && unjudged.length === 0 && unmeasured.length === 0) {
    lines.push("Settled unread at auto: nothing; every field is checked and judged");
  } else {
    lines.push("Settled unread at auto:");
    if (shown.unread.unchecked.length > 0) {
      lines.push(`  checked by nothing: ${shown.unread.unchecked.join(", ")}`);
    }
    for (const entry of unjudged) {
      lines.push(`  not judged by ${KIND[entry.reviewer]} reviews: ${entry.fields.join(", ")}`);
    }
    if (unmeasured.length > 0) {
      const fields = unmeasured.map(({ field, questions }) => `${field} (${questions.join(", ")})`);
      lines.push(`  judged, agreement unmeasured: ${fields.join(", ")}`);
    }
  }

  lines.push("", "Agreement in detail");
  for (const row of shown.agreement) lines.push(...detail(row, "  "));

  lines.push("", "Coverage");
  for (const { field, checks } of shown.coverage.checked) {
    lines.push(
      `  ${field}: ${checks.map((check) => `${check.id} (${check.severity})`).join(", ")}`,
    );
  }
  if (shown.coverage.judged !== undefined) {
    lines.push(
      `  judged by the model, not by a check: ${shown.coverage.judged.length === 0 ? "none" : shown.coverage.judged.map(({ field, questions }) => `${field} (${questions.join(", ")})`).join(", ")}`,
    );
  }
  lines.push(
    `  checked by nothing: ${shown.coverage.unchecked.length === 0 ? "none" : shown.coverage.unchecked.join(", ")}`,
  );

  const { judgment } = shown;
  if (judgment !== undefined) {
    lines.push("", `Judgment by ${judgment.model.provider}/${judgment.model.id}`);
    for (const question of judgment.questions) {
      lines.push(
        `  ${question.id}: ${question.ask} (${question.answers}; reads ${question.covers.join(", ")})`,
      );
    }
    for (const row of judgment.agreement) lines.push(...formatAgreement(row, "  "));
    if (judgment.overruled.length === 0) lines.push("  overruled often: none");
    for (const entry of judgment.overruled) {
      const whose =
        entry.from === "reviews"
          ? "people's reviews"
          : `${entry.labeledBy ?? "a person"}'s blind labels`;
      // On a scale, an answer within the tolerance agrees, so say how far off the overruling were.
      const beyond = entry.tolerance === undefined ? "" : ` by more than ${entry.tolerance}`;
      lines.push(
        `  ${entry.question}: overruled by ${whose}${beyond} in ${formatRate(entry.overruled)} answers; reword it or drop it`,
      );
    }
    if (judgment.unvarying.length === 0) lines.push("  never varies: none");
    for (const entry of judgment.unvarying) {
      lines.push(
        `  ${entry.question}: answered ${formatAnswer(entry.answer)} in all ${entry.runs} runs, so it tells no work apart; reword it or drop it`,
      );
    }
  }

  lines.push(
    "",
    `Clean runs it takes, every one agreed, at ${Math.round(CONFIDENCE * 100)}% confidence`,
  );
  for (const row of shown.ruleOfThree) {
    lines.push(`  ${percent(row.agreement)} agreement: ${row.cleanRuns} clean runs`);
  }

  const { recency } = shown;
  lines.push("", "Recency");
  lines.push(
    recency.firstRun === undefined
      ? "  no runs yet"
      : `  runs from ${recency.firstRun} to ${recency.lastRun}; last review ${recency.lastReview ?? "none"}`,
  );
  if (recency.clientVersions.length > 0) {
    lines.push(
      `  client versions: ${recency.clientVersions.map((v) => `${v.version} (${v.runs} ${plural(v.runs, "run")} from ${v.firstRun})`).join(", ")}`,
    );
    if (recency.clientVersions.length > 1) {
      lines.push(
        `  minor-version change: ${recency.clientVersions.map((v) => v.version).join(" -> ")} are pooled here`,
      );
    }
  }
  if (recency.callout !== undefined) lines.push(`  ${recency.callout}`);

  if (shown.beside.length > 0) {
    lines.push("", "Beside, never pooled");
    for (const other of shown.beside) {
      const why =
        other.why === "previous_major"
          ? "the client's previous major version"
          : `the previous contract version, whose agent view differs; replay moved ${other.moved ?? 0} of its runs`;
      lines.push(`  ${other.population}: ${why}`);
      for (const row of other.agreement) lines.push(`    ${lead(row)}`);
    }
  }

  lines.push("", "Corrections");
  if (shown.corrections.length === 0) lines.push("  none");
  for (const correction of shown.corrections) {
    const before = correction.before === undefined ? "nothing" : JSON.stringify(correction.before);
    lines.push(
      `  ${correction.runId} (${correction.evidence}) ${correction.field}: ${before} -> ${JSON.stringify(correction.after)}, by ${correction.reviewer.name} (${correction.reviewer.kind}) at ${correction.reviewedAt}${correction.note === undefined ? "" : `; ${correction.note}`}${correction.withdrawn === undefined ? "" : `; withdrawn: ${correction.withdrawn}`}`,
    );
  }

  lines.push("", "Rejects");
  if (shown.rejects.length === 0) lines.push("  none");
  for (const reject of shown.rejects) {
    lines.push(
      `  ${reject.runId} (${reject.evidence}) by ${reject.reviewer.name} (${reject.reviewer.kind}) at ${reject.reviewedAt}: ${reject.reason}`,
    );
  }

  lines.push("", "Correction rate by field, in windows of reviews in run order");
  if (shown.rates.length === 0) lines.push("  no reviews yet");
  for (const rate of shown.rates) {
    lines.push(
      `  ${rate.field} (${KIND[rate.reviewer]}): ${rate.windows.map((w) => `${w.corrected}/${w.reviewed}`).join(", ")}`,
    );
  }

  lines.push("", "Decisions");
  if (shown.decisions.length === 0) lines.push("  none");
  for (const decision of shown.decisions) {
    lines.push(
      `  ${decision.at} ${decision.by}: ${decision.action}, ${decision.from} -> ${decision.to}, on case ${decision.caseHash.slice(0, 12)}: ${decision.reason}`,
    );
  }
  return lines;
}

/** One row of the lead: clean runs agreed, and the bound they support. */
function lead(row: AgreementRow): string {
  const names = row.approvers.map((approver) => approver.name).join(", ");
  const who = `Agreement, ${KIND[row.reviewer]}${names === "" ? "" : ` (${names})`}`;
  if (row.lowerBound === undefined) return `${who}: no clean runs reviewed`;
  return `${who}: ${row.agreed} of ${row.clean} clean ${plural(row.clean, "run")} approved unchanged; at least ${percent(row.lowerBound)} at ${Math.round(CONFIDENCE * 100)}% confidence`;
}

function detail(row: AgreementRow, indent: string): string[] {
  const lines = [
    `${indent}${KIND[row.reviewer]}: ${row.clean} clean (${row.live} live, ${row.replayed} replayed), ${row.agreed} approved unchanged`,
    `${indent}  approved by: ${row.approvers.length === 0 ? "nobody" : row.approvers.map((a) => `${a.name} ${a.runs}`).join(", ")}`,
  ];
  for (const run of row.disagreed) {
    lines.push(
      `${indent}  ${run.runId} (${run.evidence}): ${run.action === "reject" ? "rejected" : `corrected ${run.fields.join(", ")}`}`,
    );
  }
  lines.push(
    `${indent}  not judged: ${row.unjudged.length === 0 ? "none" : row.unjudged.join(", ")}`,
  );
  return lines;
}

function percent(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

/** The replay a fulfiller qualified on, or failed to, under the lead it qualifies. */
function qualificationLines(qualification: PromotionCase["qualification"]): string[] {
  if (qualification === undefined) return [];
  const { cases, reproduced, at, by } = qualification;
  const head = qualification.qualifies
    ? `Qualified by replay: reproduced all ${cases} generated evals (${at}, by ${by})`
    : `Not qualified by replay: reproduced ${reproduced} of ${cases} generated evals, so it may not fill the contract (${at}, by ${by})`;
  return [
    head,
    ...qualification.misses.map(
      (miss) =>
        `  missed ${miss.runId} review ${miss.reviewSeq}: ${miss.error ?? `differs at ${miss.fields.join(", ")}`}`,
    ),
  ];
}

/**
 * The replay row, under the lead it's never pooled with: what was replayed and from when, then
 * how the replays agreed, by the automated reviewer that scored them.
 */
function replayLines(replay: PromotionCase["replay"]): string[] {
  if (replay === undefined) return [];
  const tried = replay.replayed + replay.notReplayable.length;
  const scored = replay.clean - replay.waiting;
  const versions = replay.versions.join(", ");
  const lines = [
    `Replayed: ${replay.replayed} of ${tried} captured ${plural(tried, "case")} (${replay.at}, by ${replay.by}), scored by the automated reviewer "${replay.reviewer.name}", never pooled`,
    `  cases from ${plural(replay.versions.length, "version")} ${versions}${replay.captured === undefined ? "" : `, captured ${replay.captured.first} to ${replay.captured.last}`}`,
    scored === 0
      ? `  ${replay.clean} clean ${plural(replay.clean, "replay")}, none scored yet`
      : `  agreement, replay (automated): ${replay.agreed} of ${scored} clean ${plural(scored, "replay")} matched; at least ${percent(replay.lowerBound ?? 0)} at ${Math.round(CONFIDENCE * 100)}% confidence`,
  ];
  if (replay.waiting > 0) {
    lines.push(
      `  waiting for a person: ${replay.waiting} clean ${plural(replay.waiting, "replay")} with fields no case had a value for`,
    );
  }
  for (const run of replay.disagreed) {
    const judged = new Set(run.judgedWrong?.fields ?? []);
    const differed = run.fields.filter((field) => !judged.has(field));
    const parts = [
      ...(differed.length === 0 ? [] : [`differs at ${differed.join(", ")}`]),
      ...(run.judgedWrong === undefined
        ? []
        : [`judged wrong by ${run.judgedWrong.by} at ${run.judgedWrong.fields.join(", ")}`]),
    ];
    lines.push(
      `  ${run.runId} (case ${run.of.runId} review ${run.of.reviewSeq}): ${parts.join("; ")}`,
    );
  }
  for (const missed of replay.notReplayable) {
    lines.push(
      `  not replayable: ${missed.runId} review ${missed.reviewSeq} (version ${missed.version}): ${missed.reason}`,
    );
  }
  return lines;
}
