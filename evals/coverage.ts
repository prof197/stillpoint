import {
  type AnyContract,
  answerDefinitions,
  BUILTIN_CHECKS,
  describeAnswer,
  type Field,
  judgedFields,
  type Route,
} from "stillpoint";
import type { BreakOneFieldResult } from "./break-one-field.ts";

const EXTRACTED_MATCHES_SOURCE = BUILTIN_CHECKS.extractedMatchesSource.id;

/**
 * The contract's coverage as Markdown: each field against each contract check, marking every
 * declared cover proven or not, the built-in check on extracted values, and the fields no check
 * covers, and how many golden offers prove it by route. The text depends only on the contract,
 * the proof and the golden offers, so a committed copy shows drift.
 */
export function coverageReport(
  contract: AnyContract,
  proof: Pick<BreakOneFieldResult, "fires">,
  unchecked: readonly string[],
  routes: readonly Route[],
): string {
  const count = (route: Route) => routes.filter((r) => r === route).length;
  const checks = contract.checks;
  const header = [
    "Field",
    "Kind",
    ...checks.map((check) => `\`${check.id}\``),
    `\`${EXTRACTED_MATCHES_SOURCE}\``,
  ];
  const rows = Object.entries(contract.fields).map(([name, field]) => [
    `\`${name}\``,
    kindOf(field),
    ...checks.map((check) => {
      const covered = (check.covers as readonly string[]).includes(name);
      const fired = proof.fires.get(check.id)?.has(name) ?? false;
      if (covered) return fired ? "proven" : "**not proven**";
      return fired ? "**fires, not covered**" : "";
    }),
    extractedParts(field),
  ]);

  return [
    `# Coverage: ${contract.name}`,
    "",
    `Version ${contract.version}. Written by the check evals; \`npx vitest run evals -u\` rewrites it.`,
    "",
    table([header, ...rows]),
    "",
    "A contract check's column marks each field it covers: proven when break-one-field found a",
    "change to the field that made the check fire on a golden offer where it had passed, not",
    "proven when no change did. A field it doesn't cover is blank unless a change to the field",
    "made the check fire, which break-one-field fails on. The built-in",
    `\`${EXTRACTED_MATCHES_SOURCE}\` covers every extracted value, or extracted part of a list,`,
    "by construction, so it needs no proof.",
    "",
    "## Checks",
    "",
    ...checks.map((check) => {
      const gate = check.severity === "blocker" && check.gate === true ? ", gate" : "";
      return `- \`${check.id}\`: ${check.severity}${gate}`;
    }),
    "",
    ...judgmentSection(contract),
    "## Unchecked fields",
    "",
    unchecked.length === 0
      ? contract.judgment === undefined
        ? "None: every field is covered by a contract check or the built-in `extracted_matches_source`."
        : "None: every field is covered by a contract check, the built-in `extracted_matches_source` or a judgment question."
      : unchecked.map((name) => `- \`${name}\``).join("\n"),
    "",
    "## Golden offers",
    "",
    `${routes.length} golden offers, each held to its exact findings, outcome and route: ` +
      `${count("settled")} settle, ${count("review")} go to review and ${count("blocked")} are blocked.`,
    "",
  ].join("\n");
}

/**
 * The judgment's questions and the fields they judge, apart from the checks: a judged field is
 * read by a model, not proven by break-one-field, so it gets no column in the table.
 */
function judgmentSection(contract: AnyContract): string[] {
  const judgment = contract.judgment;
  if (judgment === undefined) return [];
  const judged = judgedFields(contract);
  return [
    "## Judgment",
    "",
    `Answered by \`${judgment.model.provider}/${judgment.model.id}\`. Judged fields: ${judged.map((name) => `\`${name}\``).join(", ")}.`,
    "",
    ...Object.entries(judgment.questions).flatMap(([id, question]) => {
      const answer = describeAnswer(question.answer);
      const revise = question.revise === true ? ", the agent may revise" : "";
      const covers = question.covers.map((name: string) => `\`${name}\``).join(", ");
      const meanings = Object.entries(answerDefinitions(question.answer) ?? {});
      return [
        `- \`${id}\` (${answer}, reads ${covers}${revise}): ${question.ask}`,
        ...(question.criteria === undefined ? [] : [`  - Criteria: ${question.criteria}`]),
        ...meanings.map(([value, meaning]) => `  - \`${value}\`: ${meaning}`),
      ];
    }),
    "",
  ];
}

function kindOf(field: Field): string {
  if (field.kind !== "list") return field.kind;
  const parts = Object.entries(field.parts).map(([name, part]) => `${name} (${part.kind})`);
  return `list: ${parts.join(", ")}`;
}

/** Which values the built-in check compares to their sources: the field, or its extracted parts. */
function extractedParts(field: Field): string {
  if (field.kind !== "list") return field.kind === "extracted" ? "yes" : "";
  const parts = Object.entries(field.parts).filter(([, part]) => part.kind === "extracted");
  return parts.length === 0 ? "" : parts.map(([name]) => name).join(", ");
}

/** A Markdown table with padded columns, as Biome formats it, so the committed report lints. */
function table(rows: readonly (readonly string[])[]): string {
  const [header = [], ...body] = rows;
  const widths = header.map((_, at) => Math.max(3, ...rows.map((row) => (row[at] ?? "").length)));
  const line = (cells: readonly string[]) =>
    `| ${widths.map((width, at) => (cells[at] ?? "").padEnd(width)).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...body.map(line)].join(
    "\n",
  );
}
