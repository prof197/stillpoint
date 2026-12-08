import {
  type AnyContract,
  answersAgree,
  answersAgreeWithin,
  judgmentRequest,
  type Question,
  toleranceOf,
} from "../contract/index.ts";
import {
  casesOf,
  type LabeledCase,
  type StoredEvent,
  type StoredEventOf,
  sourcesOfCase,
} from "../ledger/index.ts";
import type { BlindLabels } from "./labels.ts";
import type { Rate } from "./types.ts";

/** The model's answers for a judgment request, by its key; undefined when none were recorded. */
export type AnswersLookup = (key: string) => Readonly<Record<string, unknown>> | undefined;

/** Where a person's answers came from: a review in the ledger, or one blind label. */
export type AnswerSource =
  | { readonly kind: "review"; readonly runId: string; readonly reviewSeq: number }
  | { readonly kind: "label"; readonly key: string };

/** How often the model's answer to one question agreed with a person's. */
export interface QuestionAgreement {
  readonly question: string;
  /** Answers the model and the person agreed on exactly, of those where both answered. */
  readonly agreed: Rate;
  /**
   * For a question that declares a tolerance above 0, a scale's: the answers at most that many
   * levels apart, of the same answers. Absent at tolerance 0, where it would only repeat
   * `agreed`, so a yes/no or choice question's row reads as it always did.
   */
  readonly withinTolerance?: { readonly tolerance: number; readonly agreed: Rate };
  /**
   * Where the person's answer disagreed with the model's beyond the question's tolerance: the
   * answers that overruled it. On a scale an answer within the tolerance agrees, since the
   * question itself declares those answers alike, so only one outside it overrules.
   */
  readonly overruled: readonly AnswerSource[];
}

/**
 * Agreement with the model, one question at a time, among one kind of answer: answers people
 * gave in reviews, an automated reviewer's, or one person's blind labels. Each is its own row,
 * never pooled with another: an automated reviewer isn't a person, and a person labeling a
 * sample blind isn't one settling work in the loop.
 */
export interface AnswerAgreement {
  readonly from: "person" | "automated" | "blind_labels";
  /** For blind labels: who labeled, and when. */
  readonly labeledBy?: string;
  readonly labeledAt?: string;
  /** Every question the judgment asks, in its order, those nobody answered included. */
  readonly questions: readonly QuestionAgreement[];
  /** Reviews or labels that gave answers but whose model answers weren't found: never dropped. */
  readonly unmatched: readonly AnswerSource[];
}

type Review = StoredEventOf<"reviewed">;
type Submitted = StoredEventOf<"submitted">;

/** The answers the judged events among these record, by request key; failed calls give none. */
export function answersFromEvents(
  events: Iterable<StoredEvent>,
): Map<string, Readonly<Record<string, unknown>>> {
  const found = new Map<string, Readonly<Record<string, unknown>>>();
  for (const event of events) {
    if (event.type !== "judged" || !event.result.ok || found.has(event.key)) continue;
    found.set(event.key, event.result.answers);
  }
  return found;
}

/**
 * One lookup over several: the ledger's own answers first, since they're what the runs were
 * judged on, then answers kept elsewhere, such as a committed cache.
 */
export function chainAnswers(
  ...lookups: readonly (AnswersLookup | ReadonlyMap<string, Readonly<Record<string, unknown>>>)[]
): AnswersLookup {
  return (key) => {
    for (const lookup of lookups) {
      const found = typeof lookup === "function" ? lookup(key) : lookup.get(key);
      if (found !== undefined) return found;
    }
    return undefined;
  };
}

/**
 * Agreement between the model and the answers reviewers gave, per question, from runs' histories:
 * people's row always, an automated reviewer's only when one gave answers. A run counts once, by
 * its last review that gave answers. The model's answers are those the submit before that review
 * was judged on (its `judgment.judgedSeq`), when the run ran under this contract; otherwise, or
 * when that call failed, those recorded for the request this contract puts about the agent's
 * offer the review saw. Empty for a contract without a judgment.
 */
export function reviewAgreement(
  contract: AnyContract,
  runs: readonly (readonly StoredEvent[])[],
  answers: AnswersLookup,
): AnswerAgreement[] {
  if (contract.judgment === undefined) return [];
  const tallies = { person: new Tally(contract), automated: new Tally(contract) };
  let automatedAnswered = false;
  for (const events of runs) {
    const review = events.findLast(
      (event): event is Review => event.type === "reviewed" && event.answers !== undefined,
    );
    if (review?.answers === undefined) continue;
    if (review.by.kind === "automated") automatedAnswered = true;
    const source: AnswerSource = { kind: "review", runId: review.runId, reviewSeq: review.seq };
    const model = modelAnswersFor(contract, events, review, answers);
    tallies[review.by.kind].add(source, review.answers, model);
  }
  return [
    tallies.person.row("person"),
    ...(automatedAnswered ? [tallies.automated.row("automated")] : []),
  ];
}

/**
 * Agreement between the model and one person's blind labels, per question: each label's answers
 * against the model's answers for the request key it names.
 */
export function labelAgreement(
  contract: AnyContract,
  labels: BlindLabels,
  answers: AnswersLookup,
): AnswerAgreement {
  if (labels.contract.name !== contract.name || labels.contract.version !== contract.version) {
    throw new Error(
      `Blind labels by ${labels.labeledBy} answer ${labels.contract.name}@${labels.contract.version}'s questions, not ${contract.name}@${contract.version}'s`,
    );
  }
  if (contract.judgment === undefined) {
    throw new Error(
      `Blind labels by ${labels.labeledBy} answer judgment questions, but ${contract.name}@${contract.version} has no judgment`,
    );
  }
  const tally = new Tally(contract);
  for (const label of labels.labels) {
    tally.add({ kind: "label", key: label.key }, label.answers, answers(label.key));
  }
  return { ...tally.row("blind_labels"), labeledBy: labels.labeledBy, labeledAt: labels.at };
}

/**
 * The model's answers a run counts by, one set per run: those of its latest successful judgment
 * when it ran under this contract, read through its submits, since a submit on unchanged judged
 * fields reuses an earlier call's answers rather than asking again. A failed call counts when
 * answers for its key were kept elsewhere. Otherwise, as for a run recorded under a version
 * without a judgment, the answers recorded for the request this contract puts about the agent
 * offer its last review saw, found as agreement finds them. Undefined when there are none.
 */
export function runAnswers(
  contract: AnyContract,
  events: readonly StoredEvent[],
  answers: AnswersLookup,
): Readonly<Record<string, unknown>> | undefined {
  if (contract.judgment === undefined) return undefined;
  if (underContract(contract, events)) {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      const judgedSeq =
        event?.type === "submitted"
          ? event.judgment?.judgedSeq
          : event?.type === "judged"
            ? event.seq
            : undefined;
      if (judgedSeq === undefined) continue;
      const judged = events.find((candidate) => candidate.seq === judgedSeq);
      if (judged?.type !== "judged") continue;
      const found = judged.result.ok ? judged.result.answers : answers(judged.key);
      if (found !== undefined) return found;
    }
  }
  const labeled = casesOf(events).findLast((candidate) => candidate.agentOfferSeq !== undefined);
  return labeled === undefined ? undefined : answersForAgentOffer(contract, labeled, answers);
}

function underContract(contract: AnyContract, events: readonly StoredEvent[]): boolean {
  const [start] = events;
  return (
    start?.type === "run_started" &&
    start.contract.name === contract.name &&
    start.contract.version === contract.version
  );
}

/** The model's answers behind the submit a review followed, or recorded for its request. */
function modelAnswersFor(
  contract: AnyContract,
  events: readonly StoredEvent[],
  review: Review,
  answers: AnswersLookup,
): Readonly<Record<string, unknown>> | undefined {
  if (underContract(contract, events)) {
    const submit = events.findLast(
      (event): event is Submitted => event.type === "submitted" && event.seq < review.seq,
    );
    const judgedSeq = submit?.judgment?.judgedSeq;
    const judged = events.find((event) => event.type === "judged" && event.seq === judgedSeq);
    if (judged?.type === "judged") {
      if (judged.result.ok) return judged.result.answers;
      const kept = answers(judged.key);
      if (kept !== undefined) return kept;
    }
  }
  // Under another version, or with nothing recorded at the submit, the request this contract
  // would put about the offer the review saw names the answers.
  const labeled = casesOf(events).find((candidate) => candidate.reviewSeq === review.seq);
  return labeled === undefined ? undefined : answersForAgentOffer(contract, labeled, answers);
}

/** The answers recorded for the request this contract puts about a case's agent offer. */
function answersForAgentOffer(
  contract: AnyContract,
  labeled: LabeledCase,
  answers: AnswersLookup,
): Readonly<Record<string, unknown>> | undefined {
  if (labeled.agentOfferSeq === undefined) return undefined;
  const sources = sourcesOfCase(labeled);
  const request = judgmentRequest(
    contract,
    { values: labeled.agentValues, citations: labeled.agentCitations },
    { sources },
  );
  return answers(request.key);
}

/** Per-question counts for one row, in the judgment's question order. */
class Tally {
  readonly #questions: readonly (readonly [string, Question])[];
  readonly #agreed = new Map<string, number>();
  readonly #within = new Map<string, number>();
  readonly #of = new Map<string, number>();
  readonly #overruled = new Map<string, AnswerSource[]>();
  readonly #unmatched: AnswerSource[] = [];

  constructor(contract: AnyContract) {
    this.#questions = Object.entries(contract.judgment?.questions ?? {});
  }

  add(
    source: AnswerSource,
    person: Readonly<Record<string, unknown>>,
    model: Readonly<Record<string, unknown>> | undefined,
  ): void {
    if (model === undefined) {
      this.#unmatched.push(source);
      return;
    }
    for (const [id, question] of this.#questions) {
      // Only answers both gave are compared: a question the person left blank says nothing.
      if (!Object.hasOwn(person, id) || !Object.hasOwn(model, id)) continue;
      this.#of.set(id, (this.#of.get(id) ?? 0) + 1);
      // Through the question's kind, so a kind whose near answers agree needs nothing here.
      if (answersAgree(question.answer, model[id], person[id])) {
        this.#agreed.set(id, (this.#agreed.get(id) ?? 0) + 1);
      }
      if (answersAgreeWithin(question.answer, model[id], person[id])) {
        this.#within.set(id, (this.#within.get(id) ?? 0) + 1);
      } else {
        this.#overruled.set(id, [...(this.#overruled.get(id) ?? []), source]);
      }
    }
  }

  row(from: AnswerAgreement["from"]): AnswerAgreement {
    return {
      from,
      questions: this.#questions.map(([id, question]): QuestionAgreement => {
        const of = this.#of.get(id) ?? 0;
        const tolerance = toleranceOf(question.answer);
        return {
          question: id,
          agreed: { count: this.#agreed.get(id) ?? 0, of },
          ...(tolerance === 0
            ? {}
            : { withinTolerance: { tolerance, agreed: { count: this.#within.get(id) ?? 0, of } } }),
          overruled: this.#overruled.get(id) ?? [],
        };
      }),
      unmatched: [...this.#unmatched],
    };
  }
}
