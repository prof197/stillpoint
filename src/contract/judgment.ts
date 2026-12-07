import { z } from "zod";
import type { FieldName, Fields, Values } from "./fields.ts";
import { hashJson } from "./hash.ts";
import type { Citations, RunContext, Source } from "./sources.ts";

/**
 * A question's answer: yes or no, or one of a short list of choices, never free text, so a
 * person's answer to the same question can be compared with the model's one question at a time.
 * Each member has its kind in ANSWER_KINDS; a new kind, such as a numeric scale, joins both.
 */
export type AnswerSchema = z.ZodBoolean | z.ZodEnum;

/** The kinds of answer a question can take: `yes_no` for `z.boolean()`, `choice` for `z.enum`. */
export type AnswerKind = "yes_no" | "choice";

interface AnswerKindRules {
  /** Whether a schema is this kind's. */
  matches(schema: unknown): boolean;
  /** The answers a person may give, for a form or a report: `yes / no`, `formal / warm`. */
  describe(schema: AnswerSchema): string;
  /**
   * Whether two parsed answers agree. Equality for every kind so far; a scale might allow a
   * step either way, which is why agreement is the kind's to say and not its callers'.
   */
  agree(a: unknown, b: unknown): boolean;
}

// Everything that depends on what an answer can be lives here, so validation, reports and
// agreement never branch on schema classes themselves.
const ANSWER_KINDS: Readonly<Record<AnswerKind, AnswerKindRules>> = {
  yes_no: {
    matches: (schema) => schema instanceof z.ZodBoolean,
    describe: () => "yes / no",
    agree: (a, b) => a === b,
  },
  choice: {
    matches: (schema) => schema instanceof z.ZodEnum,
    describe: (schema) =>
      ((schema as z.ZodEnum).options as readonly unknown[]).map(String).join(" / "),
    agree: (a, b) => a === b,
  },
};

/** The kind of answer a schema asks for, or undefined when it isn't one a question may take. */
export function answerKindOf(schema: unknown): AnswerKind | undefined {
  return (Object.keys(ANSWER_KINDS) as AnswerKind[]).find((kind) =>
    ANSWER_KINDS[kind].matches(schema),
  );
}

function rulesOf(schema: AnswerSchema): AnswerKindRules {
  const kind = answerKindOf(schema);
  if (kind === undefined) throw new Error("Not an answer schema: yes or no, or a list of choices");
  return ANSWER_KINDS[kind];
}

/** The answers a question takes, as a person reads them: `yes / no`, `formal / warm / casual`. */
export function describeAnswer(schema: AnswerSchema): string {
  return rulesOf(schema).describe(schema);
}

/**
 * Whether two answers to one question agree, as the model's and a person's are compared. An
 * answer the question's schema doesn't take agrees with nothing.
 */
export function answersAgree(schema: AnswerSchema, a: unknown, b: unknown): boolean {
  const left = schema.safeParse(a);
  const right = schema.safeParse(b);
  return left.success && right.success && rulesOf(schema).agree(left.data, right.data);
}

/** One question the judgment's model answers about the work. */
export interface Question<F extends Fields = Fields> {
  /** What the model is asked, as a person would be asked it. */
  readonly ask: string;
  /** The fields the question reads; they count as judged, apart from code-checked. */
  readonly covers: readonly FieldName<F>[];
  readonly answer: AnswerSchema;
  /**
   * Whether a finding resting on this question goes back to the agent to revise, like a
   * blocker, within the run's try limit. Off by default: a finding the agent may not revise
   * against ends its turn in review. A run that revised against one always goes to a person.
   */
  readonly revise?: boolean;
}

export type Questions<F extends Fields = Fields> = Readonly<Record<string, Question<F>>>;

/** The model's answers, one per question, each typed by its question's schema. */
export type Answers<Q extends Readonly<Record<string, { readonly answer: AnswerSchema }>>> = {
  readonly [K in keyof Q]: z.output<Q[K]["answer"]>;
};

/**
 * What a judge reports: a flag that sends the work to a person, or info that's only recorded,
 * never a blocker, so a model can send work to a person but never refuse it. Each finding names
 * the questions it rests on: its paths must lie in the fields those questions cover, the agent
 * may revise against it only if every one of them allows it, and a person's verdict on it
 * counts toward each one's agreement.
 */
export interface JudgmentFinding<K extends string = string> {
  readonly severity: "flag" | "info";
  // Typed by question id rather than by the questions, so a specific judgment's findings are
  // findings of the general type too.
  readonly questions: readonly K[];
  readonly path: string | readonly string[];
  readonly message: string;
}

/** The model a judgment pins: changing it changes the answers, so it bumps the version. */
export interface PinnedModel {
  /** Who serves it, as the judgment source knows them: `anthropic`, `openai`, `google`. */
  readonly provider: string;
  readonly id: string;
}

/**
 * A contract's one judgment: questions one call to the pinned model answers as structured data,
 * and a judge that turns the answers, read with the judged values, into findings. The judge is
 * code, so how many "no" answers a flag takes can depend on the work, such as no slack at all
 * for a large gift.
 */
export interface Judgment<F extends Fields = Fields, Q extends Questions<F> = Questions<F>> {
  readonly model: PinnedModel;
  readonly questions: Q;
  // Method syntax keeps judgments of specific contracts assignable to the general type.
  judge(answers: Answers<Q>, values: Values<F>): readonly JudgmentFinding<keyof Q & string>[];
}

/** The check id every judgment finding is recorded under; contract checks can't use it. */
export const JUDGMENT_CHECK_ID = "judgment";

/**
 * Everything the model is shown, and so everything its answers depend on: the questions, the
 * judged values and the sources they cite. A judgment source answers it; its key names the
 * answers in a cache.
 */
export interface JudgmentRequest {
  readonly model: PinnedModel;
  readonly questions: readonly {
    readonly id: string;
    readonly ask: string;
    /** The answer's JSON Schema, for a structured reply. */
    readonly answer: Readonly<Record<string, unknown>>;
  }[];
  /** The values of the fields some question covers, in contract order. */
  readonly values: Readonly<Record<string, unknown>>;
  /** The sources those values cite, at or under their paths: field by field, path by path. */
  readonly sources: readonly JudgedSource[];
  /**
   * A hash of the model, the questions and the values and sources read. Equal keys mean the
   * same question put to the same model about the same work, so cached answers stand in for a
   * call: replay and CI never call a model. The contract's name and version aren't in it, so a
   * version that only changes checks reuses its predecessor's answers.
   */
  readonly key: string;
}

/**
 * A cited source as the model sees it: its content, and which lookup or dependency it came
 * from. An upstream source leaves out its run's id, so the same upstream values ask the same
 * question whichever run gave them.
 */
export type JudgedSource =
  | { readonly kind: "lookup"; readonly lookup: string; readonly content: unknown }
  | { readonly kind: "upstream"; readonly dependency: string; readonly content: unknown }
  | { readonly kind: "supplied"; readonly content: string };

/** What a judgment source gives back: the answers, or why there are none, and what it cost. */
export type JudgmentReply =
  | {
      readonly ok: true;
      readonly answers: Readonly<Record<string, unknown>>;
      /** Whether the answers came from a cache rather than a call. */
      readonly cached: boolean;
      readonly costUsd: number;
    }
  | { readonly ok: false; readonly error: string; readonly costUsd: number };

/**
 * Where a submit gets its judgment's answers: one async call, or a cache. The answers are
 * recorded before the judge reads them, so validation itself stays synchronous.
 */
export type JudgmentSource = (request: JudgmentRequest) => Promise<JudgmentReply>;

function judgedSource(source: Source): JudgedSource {
  switch (source.kind) {
    case "lookup":
      return { kind: "lookup", lookup: source.lookup, content: source.content };
    case "upstream":
      return { kind: "upstream", dependency: source.dependency, content: source.content };
    case "supplied":
      return { kind: "supplied", content: source.content };
  }
}

/** The fields some question covers, in contract order. */
export function judgedFields(contract: {
  readonly fields: Fields;
  readonly judgment?: Judgment | undefined;
}): string[] {
  const covered = new Set(
    Object.values(contract.judgment?.questions ?? {}).flatMap((question) => question.covers),
  );
  return Object.keys(contract.fields).filter((field) => covered.has(field));
}

/**
 * The request a draft's judgment puts to its model. Only the judged fields and the sources they
 * cite go in, so a change elsewhere in the draft keeps the key, and the cached answers, as they
 * were.
 */
export function judgmentRequest(
  contract: { readonly fields: Fields; readonly judgment?: Judgment | undefined },
  draft: { readonly values: Readonly<Record<string, unknown>>; readonly citations: Citations },
  run: Pick<RunContext, "sources">,
): JudgmentRequest {
  const judgment = contract.judgment;
  if (judgment === undefined) throw new Error("The contract has no judgment");
  const fields = judgedFields(contract);
  const values = Object.fromEntries(
    fields.filter((field) => Object.hasOwn(draft.values, field)).map((f) => [f, draft.values[f]]),
  );
  // Field by field, paths in code-unit order, so how offers happened to merge can't change the
  // key.
  const paths = Object.keys(draft.citations).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const cited: string[] = [];
  for (const field of fields) {
    for (const path of paths) {
      if (path !== field && !path.startsWith(`${field}.`)) continue;
      for (const { source } of draft.citations[path] ?? []) {
        if (!cited.includes(source)) cited.push(source);
      }
    }
  }
  const sources = cited.flatMap((id): JudgedSource[] => {
    const source = run.sources.find((candidate) => candidate.id === id);
    if (source === undefined) return [];
    return [judgedSource(source)];
  });
  const questions = Object.entries(judgment.questions).map(([id, question]) => {
    const { $schema: _, ...answer } = z.toJSONSchema(question.answer);
    return { id, ask: question.ask, answer };
  });
  const key = hashJson({ model: judgment.model, questions, values, sources });
  return { model: judgment.model, questions, values, sources, key };
}
