import { z } from "zod";
import type { FieldName, Fields, Values } from "./fields.ts";
import { hashJson } from "./hash.ts";
import type { Citations, RunContext, Source } from "./sources.ts";

/**
 * A question's answer: yes or no, one of a short list of choices, or a level on a scale, never
 * free text, so a person's answer to the same question can be compared with the model's one
 * question at a time. Each member has its kind in ANSWER_KINDS; a new kind joins both.
 */
export type AnswerSchema = z.ZodBoolean | z.ZodEnum | z.ZodNumber;

/**
 * The kinds of answer a question can take: `yes_no` for `z.boolean()`, `choice` for an enum
 * (from `choice()`, with a definition for each option), and `scale` for `scale()`.
 */
export type AnswerKind = "yes_no" | "choice" | "scale";

/** A scale's levels, each an integer from `from` to `to`, and how far apart two answers agree. */
export interface ScaleDeclaration {
  readonly from: number;
  readonly to: number;
  /** What the work does at each level, written so a person and the model place it alike. */
  readonly levels: Readonly<Record<number, string>>;
  /** How many levels apart two answers may be and still count as agreeing within tolerance. */
  readonly tolerance: number;
}

type Declaration =
  | { readonly kind: "choice"; readonly definitions: Readonly<Record<string, string>> }
  | ({ readonly kind: "scale" } & ScaleDeclaration);

// What `choice()` and `scale()` declare beyond the Zod schema they return. Kept beside the
// schema rather than in it, so the schema stays a plain enum or integer, and its JSON Schema the
// one a provider's structured output accepts.
const declared = z.registry<Declaration>();

const blank = (text: unknown) => typeof text !== "string" || text.trim() === "";

/**
 * A choice question's answer: one of these options, each with its definition. The definitions
 * go to the model with the question and show wherever the answers do, and options must not
 * overlap, so the work fits one of them.
 */
export function choice<const O extends Readonly<Record<string, string>>>(
  definitions: O,
): z.ZodEnum<{ [K in keyof O & string]: K }> {
  const options = Object.keys(definitions);
  if (options.length < 2) throw new Error("A choice needs at least two options.");
  for (const option of options) {
    if (option.trim() === "") throw new Error("A choice's options must be named.");
    if (blank(definitions[option])) {
      throw new Error(`The choice "${option}" needs a definition.`);
    }
  }
  const schema = z.enum(options as [string, ...string[]]);
  declared.add(schema, { kind: "choice", definitions: { ...definitions } });
  return schema as unknown as z.ZodEnum<{ [K in keyof O & string]: K }>;
}

/**
 * A scale question's answer: an integer level from `from` to `to`, each level with a written
 * description, compared with a person's answer exactly and within `tolerance` levels.
 */
export function scale(declaration: ScaleDeclaration): z.ZodNumber {
  const { from, to, levels, tolerance } = declaration;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    throw new Error("A scale runs from one integer up to a greater one.");
  }
  const keys = Object.keys(levels);
  for (let level = from; level <= to; level += 1) {
    if (blank(levels[level])) throw new Error(`The scale's level ${level} needs a description.`);
  }
  const outside = keys.filter((key) => {
    const level = Number(key);
    return !Number.isSafeInteger(level) || level < from || level > to;
  });
  if (outside.length > 0) {
    throw new Error(`The scale runs from ${from} to ${to}, but describes ${outside.join(", ")}.`);
  }
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance >= to - from) {
    throw new Error(
      `A scale's tolerance is a whole number of levels from 0 to ${to - from - 1}, so answers at either end never agree.`,
    );
  }
  const schema = z.int().min(from).max(to);
  const copied: Record<number, string> = {};
  for (let level = from; level <= to; level += 1) copied[level] = levels[level] as string;
  declared.add(schema, { kind: "scale", from, to, levels: copied, tolerance });
  return schema;
}

function scaleOf(schema: unknown): ScaleDeclaration | undefined {
  if (!(schema instanceof z.ZodNumber)) return undefined;
  const declaration = declared.get(schema);
  return declaration?.kind === "scale" ? declaration : undefined;
}

interface AnswerKindRules {
  /** Whether a schema is this kind's. */
  matches(schema: unknown): boolean;
  /** The answers a person may give, for a form or a report: `yes / no`, `1 to 5, within 1`. */
  describe(schema: AnswerSchema): string;
  /** How many steps apart two parsed answers may be and still agree within tolerance. */
  tolerance(schema: AnswerSchema): number;
  /** The answer's JSON Schema, as a request shows it to the model and its reply is held to. */
  jsonSchema(schema: AnswerSchema): Record<string, unknown>;
}

function zodJsonSchema(schema: AnswerSchema): Record<string, unknown> {
  const { $schema: _, ...rest } = z.toJSONSchema(schema);
  return rest;
}

// Everything that depends on what an answer can be lives here, so validation, reports and
// agreement never branch on schema classes themselves.
const ANSWER_KINDS: Readonly<Record<AnswerKind, AnswerKindRules>> = {
  yes_no: {
    matches: (schema) => schema instanceof z.ZodBoolean,
    describe: () => "yes / no",
    tolerance: () => 0,
    jsonSchema: zodJsonSchema,
  },
  choice: {
    matches: (schema) => schema instanceof z.ZodEnum,
    describe: (schema) =>
      ((schema as z.ZodEnum).options as readonly unknown[]).map(String).join(" / "),
    tolerance: () => 0,
    jsonSchema: zodJsonSchema,
  },
  scale: {
    // A bare number isn't a scale: its levels need descriptions, which only `scale()` declares.
    matches: (schema) => scaleOf(schema) !== undefined,
    describe: (schema) => {
      const { from, to, tolerance } = scaleOf(schema) as ScaleDeclaration;
      return `${from} to ${to}, within ${tolerance}`;
    },
    tolerance: (schema) => (scaleOf(schema) as ScaleDeclaration).tolerance,
    // Every level listed, not a minimum and maximum: structured output takes an enum of
    // integers, but some providers refuse numeric bounds rather than ignore them.
    jsonSchema: (schema) => {
      const { from, to } = scaleOf(schema) as ScaleDeclaration;
      return { type: "integer", enum: Array.from({ length: to - from + 1 }, (_, i) => from + i) };
    },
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
  if (kind === undefined) {
    throw new Error("Not an answer schema: yes or no, a list of choices, or a scale");
  }
  return ANSWER_KINDS[kind];
}

/** The answers a question takes, as a person reads them: `yes / no`, `1 to 5, within 1`. */
export function describeAnswer(schema: AnswerSchema): string {
  return rulesOf(schema).describe(schema);
}

/**
 * What each answer means, by the answer as text: a choice's definitions or a scale's level
 * descriptions. Undefined for yes or no, and for a choice declared without definitions, as
 * versions written before they were required were.
 */
export function answerDefinitions(
  schema: AnswerSchema,
): Readonly<Record<string, string>> | undefined {
  const declaration = declared.get(schema);
  if (declaration === undefined) return undefined;
  if (declaration.kind === "choice") return declaration.definitions;
  return Object.fromEntries(
    Object.entries(declaration.levels).map(([level, text]) => [String(level), text]),
  );
}

/** How many steps apart two answers to this question may be and still agree within tolerance. */
export function toleranceOf(schema: AnswerSchema): number {
  return rulesOf(schema).tolerance(schema);
}

/**
 * Whether two answers to one question agree exactly, as the model's and a person's are
 * compared. An answer the question's schema doesn't take agrees with nothing.
 */
export function answersAgree(schema: AnswerSchema, a: unknown, b: unknown): boolean {
  const left = schema.safeParse(a);
  const right = schema.safeParse(b);
  return left.success && right.success && left.data === right.data;
}

/**
 * Whether two answers agree within the question's tolerance: on a scale, at most that many
 * levels apart; for any other kind, exactly.
 */
export function answersAgreeWithin(schema: AnswerSchema, a: unknown, b: unknown): boolean {
  const left = schema.safeParse(a);
  const right = schema.safeParse(b);
  if (!left.success || !right.success) return false;
  if (typeof left.data === "number" && typeof right.data === "number") {
    return Math.abs(left.data - right.data) <= toleranceOf(schema);
  }
  return left.data === right.data;
}

/**
 * What a question lacks that the current version of a contract must give it: written criteria,
 * and a definition for each choice. Empty when it lacks nothing. `stillpoint check` refuses a
 * current version with any; a frozen version, written before they were required, keeps its
 * questions as they were recorded, so its cached answers keep their keys.
 */
export function questionGaps(question: Pick<Question, "criteria" | "answer">): string[] {
  const gaps: string[] = [];
  if (blank(question.criteria)) gaps.push("written criteria");
  if (
    answerKindOf(question.answer) === "choice" &&
    answerDefinitions(question.answer) === undefined
  ) {
    gaps.push("a definition for each choice (declare it with choice())");
  }
  return gaps;
}

/** One question the judgment's model answers about the work. */
export interface Question<F extends Fields = Fields> {
  /** What the model is asked, as a person would be asked it. */
  readonly ask: string;
  /**
   * What the answer rests on, written so a person and the model answer alike: what counts, what
   * doesn't, and what to do at the edges. Required in the current version of a contract, where
   * `stillpoint check` refuses a question without it; optional here only so frozen versions,
   * written before it was required, still load unchanged.
   */
  readonly criteria?: string;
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
    /** Left out for a question declared without it, so a frozen version's key is unchanged. */
    readonly criteria?: string;
    /** The answer's JSON Schema, for a structured reply. */
    readonly answer: Readonly<Record<string, unknown>>;
    /** What each answer means, by the answer as text: a choice's definitions, a scale's levels. */
    readonly definitions?: Readonly<Record<string, string>>;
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
    const answer = rulesOf(question.answer).jsonSchema(question.answer);
    const definitions = answerDefinitions(question.answer);
    return {
      id,
      ask: question.ask,
      ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
      answer,
      ...(definitions === undefined ? {} : { definitions }),
    };
  });
  const key = hashJson({ model: judgment.model, questions, values, sources });
  return { model: judgment.model, questions, values, sources, key };
}
