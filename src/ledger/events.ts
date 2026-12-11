import { z } from "zod";
import { citationSchema, hashJson, type RecordedFinding } from "../contract/index.ts";
import { parseReplayPopulation } from "./population.ts";

/**
 * The ledger's records. A run's history is a list of events, appended in order and never
 * changed: the run starting, each lookup call, each offer, each submit, each review and at most
 * one settlement. Every stored form is JSON, so any storage can keep it, and every event is
 * parsed with these schemas on the way in and on the way out.
 */

const at = z.iso.datetime({ offset: true }).describe("When it happened, ISO 8601.");
const json = z.json();
const hash = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 hash in hex");

/**
 * Who acted: the agent filling the contract, a named person reviewing it, or a named automated
 * actor: a reviewer such as the agent evals' reviewer that settles runs against known right
 * values, or a judgment's model, named `<provider>/<id>`. An automated review is a label of its
 * own and never passes as a person's: stats and promotion can tell them apart.
 */
export const personSchema = z.strictObject({ kind: z.literal("person"), name: z.string().min(1) });
export const automatedSchema = z.strictObject({
  kind: z.literal("automated"),
  name: z.string().min(1),
});
export const reviewerSchema = z.discriminatedUnion("kind", [personSchema, automatedSchema]);
export const actorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agent") }),
  personSchema,
  automatedSchema,
]);
export type Actor = z.output<typeof actorSchema>;
export type Person = z.output<typeof personSchema>;
export type Automated = z.output<typeof automatedSchema>;
export type Reviewer = z.output<typeof reviewerSchema>;

export const recordedFindingSchema = z.strictObject({
  checkId: z.string().min(1),
  checkKind: z.enum(["builtin", "contract", "judgment"]),
  severity: z.enum(["blocker", "flag", "info"]),
  path: z.array(z.string().min(1)).min(1),
  message: z.string(),
  /** For a judgment finding, the questions it rests on. */
  questions: z.array(z.string().min(1)).min(1).optional(),
  /** Set when the agent may revise against this flag. */
  revise: z.literal(true).optional(),
});

export type StoredFinding = z.output<typeof recordedFindingSchema>;

/** A finding as the ledger stores it: its own copy of the paths and questions. */
export function recordFinding(finding: RecordedFinding): StoredFinding {
  const { questions, revise, ...rest } = finding;
  return {
    ...rest,
    path: [...finding.path],
    ...(questions === undefined ? {} : { questions: [...questions] }),
    ...(revise === undefined ? {} : { revise }),
  };
}

export const citationsSchema = z.record(z.string(), z.array(citationSchema));

/** Values and their citations: what one offer sent, or the draft all offers add up to. */
export const draftSchema = z.strictObject({
  values: z.record(z.string(), json),
  citations: citationsSchema,
});
export type Draft = z.output<typeof draftSchema>;

/** One reason a submit went where it went. Every reason that applies is recorded. */
export const reasonSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("blocker"), finding: recordedFindingSchema }),
  z.strictObject({ kind: z.literal("missing"), fields: z.array(z.string()).min(1) }),
  z.strictObject({ kind: z.literal("flag"), finding: recordedFindingSchema }),
  /** A flag the agent may revise against, sent back to it like a blocker. */
  z.strictObject({ kind: z.literal("revise"), finding: recordedFindingSchema }),
  /**
   * The run revised against these flags at earlier submits. However clean it is now, a person
   * sees what fired and what changed, at any rung.
   */
  z.strictObject({ kind: z.literal("revised"), findings: z.array(recordedFindingSchema).min(1) }),
  /** The judgment's answers couldn't be had, so a person judges in the model's place. */
  z.strictObject({ kind: z.literal("judgment_failed"), error: z.string().min(1) }),
  z.strictObject({ kind: z.literal("as_is") }),
  z.strictObject({ kind: z.literal("assist") }),
  z.strictObject({
    kind: z.literal("exhausted"),
    blockedSubmits: z.number().int().positive(),
    limit: z.number().int().positive(),
  }),
  /** A clean run at auto that a person still checks: one in every `every` of its population's. */
  z.strictObject({ kind: z.literal("spot_check"), every: z.number().int().positive() }),
  /**
   * Runs linked to this one, upstream or downstream without waiting for settlement, that need a
   * person: the chain gets one review, and its runs settle together.
   */
  z.strictObject({ kind: z.literal("chain"), runs: z.array(z.string().min(1)).min(1) }),
  /**
   * A person corrected fields of upstream runs this run's input reads, so the input was filled
   * again and the run went back to its agent for a new offer; its chain waits for it. Never
   * recorded on a submit: a run's view gives it from the `upstream_changed` event while the run
   * waits for its agent.
   */
  z.strictObject({
    kind: z.literal("refilled"),
    runs: z.array(z.string().min(1)).min(1),
    fields: z.array(z.string().min(1)).min(1),
  }),
]);
export type Reason = z.output<typeof reasonSchema>;

const base = { runId: z.string().min(1), at, by: actorSchema };

/** What validating a draft gave: its outcome, its findings and the fields it lacks. */
export const validationSchema = z.strictObject({
  outcome: z.enum(["valid", "invalid", "incomplete"]),
  findings: z.array(recordedFindingSchema),
  missing: z.array(z.string()),
});

/**
 * One upstream run a downstream run's input was filled from: which dependency it fills, which
 * of that run's offers gave the values, the values themselves, and the source the downstream run
 * cites them by. Kept whole, as lookup results are, so replay reads the input the run saw.
 */
export const upstreamLinkSchema = z.strictObject({
  /** The dependency, by the input key it fills. */
  dependency: z.string().min(1),
  runId: z.string().min(1),
  /** The upstream offer whose draft gave the values: the one it submitted, or settled on. */
  offerSeq: z.number().int().positive(),
  /** The upstream values of the fields the dependency reads, by field name. */
  values: z.record(z.string(), json),
  sourceId: z.string().min(1),
  /**
   * Recorded with the link, as the run's limits are, so which runs form a chain can be worked
   * out from the ledger alone: a link that didn't wait for settlement joins the two runs' chain.
   */
  requirePriorSettlement: z.boolean(),
});
export type UpstreamLink = z.output<typeof upstreamLinkSchema>;

export const runStartedSchema = z
  .strictObject({
    ...base,
    type: z.literal("run_started"),
    /**
     * The contract's name and declared version. The check command holds each version to a
     * fingerprint of its code before it ships, so runs don't read source to fingerprint it again.
     */
    contract: z.strictObject({ name: z.string().min(1), version: z.number().int().positive() }),
    /** stillpoint's own version: a change to validation changes findings, not contracts. */
    stillpoint: z.string().min(1),
    input: json,
    /** From the MCP handshake, on the server path. */
    client: z.strictObject({ name: z.string().min(1), version: z.string().min(1) }).optional(),
    /** From the server's or the wrapper's configuration. */
    label: z.string().min(1).optional(),
    /**
     * On the run wrapper's path: who filled the run, its declared version, held to its code by the
     * check command as a contract's is, and a hash of its configuration.
     */
    fulfiller: z
      .strictObject({
        name: z.string().min(1),
        version: z.number().int().positive(),
        configHash: z.string().min(1),
      })
      .optional(),
    population: z.string().min(1),
    blockedSubmitLimit: z.number().int().positive(),
    /**
     * Hours the run may sit open between events before stats count it as abandoned. Recorded with
     * the run, as the blocked-submit limit is, so stats work it out from the ledger alone.
     */
    idleLimitHours: z.number().positive(),
    /**
     * A hash of what the agent is shown of the contract, less its version and its checks
     * (`agentViewHash`). Across a version bump that leaves it unchanged, a run's evidence can carry
     * over through replay; one that changes it starts the evidence over. Runs recorded before it
     * existed lack it.
     */
    agentView: hash.optional(),
    /**
     * At auto, one clean run in this many still goes to a person as a spot check. Recorded with
     * the run, as its limits are, so which runs were spot checks can be worked out from the
     * ledger alone. Runs recorded before it existed lack it.
     */
    spotCheckEvery: z.number().int().positive().optional(),
    /**
     * The upstream runs the input was filled from, in the order the run named them: for each
     * dependency, one run, or several in list order for one that takes many.
     */
    upstream: z.array(upstreamLinkSchema).min(1).optional(),
    /**
     * For a replay: the captured case it fills again, by its run, the review that labeled it and
     * the contract version it ran under. A replay run is in a replay population, never settles
     * and is never reviewed: its scores are `replay_scored` events, and no live count reads it.
     */
    replayOf: z
      .strictObject({
        runId: z.string().min(1),
        reviewSeq: z.number().int().positive(),
        version: z.number().int().positive(),
      })
      .optional(),
  })
  .superRefine((start, ctx) => {
    if (
      (start.replayOf !== undefined) !==
      (parseReplayPopulation(start.population) !== undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["population"],
        message:
          start.replayOf === undefined
            ? "ends as a replay population's key does, so a live run's label can't end in \" replay\""
            : "must be a replay population for a replay run",
      });
    }
  });

/**
 * A person corrected a field an upstream run gave this run, so the run's input was filled again
 * from the corrected values: every link as it now stands, the whole input, and the run's latest
 * offer judged again under it. An approval given before this no longer covers the run.
 */
export const upstreamChangedSchema = z.strictObject({
  ...base,
  // Only a review changes an upstream run's values once the downstream run has started.
  by: reviewerSchema,
  type: z.literal("upstream_changed"),
  upstream: z.array(upstreamLinkSchema).min(1),
  input: json,
  /** The run's latest offer judged again under the new input; absent when it has none. */
  revalidated: z
    .strictObject({
      offerSeq: z.number().int().positive(),
      validation: validationSchema,
    })
    .optional(),
});

/**
 * One call to a contract's lookup. A result is recorded whole, because replay can't call a live
 * system again and expect the same answer, and becomes a source the run can cite. A failed call
 * is recorded with its error and is never a source.
 */
export const lookupCalledSchema = z.strictObject({
  ...base,
  type: z.literal("lookup_called"),
  lookup: z.string().min(1),
  args: json,
  result: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      sourceId: z.string().min(1),
      content: json,
      contentHash: hash,
    }),
    z.strictObject({ ok: z.literal(false), error: z.string() }),
  ]),
});

/**
 * An offer the loop refused before judging it, because it isn't an offer at all: not values
 * with citations and supplied text, or supplying text under a source id already taken. It
 * makes no draft. `sent` is what arrived, or null when it wasn't JSON.
 */
export const offerRefusedSchema = z.strictObject({
  ...base,
  type: z.literal("offer_refused"),
  sent: json,
  error: z.string().min(1),
});

/**
 * One offer as sent, by the agent or, for a correction, by a person, with the draft it makes
 * and that draft's validation. Text the agent supplies with an offer becomes a source.
 */
export const offerMadeSchema = z.strictObject({
  ...base,
  type: z.literal("offer_made"),
  sent: draftSchema,
  supplied: z.array(
    z.strictObject({ sourceId: z.string().min(1), content: z.string(), contentHash: hash }),
  ),
  draft: draftSchema,
  validation: validationSchema,
});

/**
 * The answers a judgment's model gave about one offer's draft, recorded before the judge reads
 * them, or why there are none. `key` names them in a cache: equal keys mean the same questions
 * put to the same model about the same work, so a replay reads them here and calls nothing.
 * The cost is what this call spent, zero when the answers came from a cache.
 */
export const judgedSchema = z.strictObject({
  ...base,
  // The model, named `<provider>/<id>`: a judgment answers as an automated actor, never as the
  // agent or a person.
  by: automatedSchema,
  type: z.literal("judged"),
  offerSeq: z.number().int().positive(),
  model: z.strictObject({ provider: z.string().min(1), id: z.string().min(1) }),
  key: hash,
  result: z.discriminatedUnion("ok", [
    z.strictObject({
      ok: z.literal(true),
      answers: z.record(z.string(), json),
      cached: z.boolean(),
    }),
    z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
  ]),
  costUsd: z.number().nonnegative(),
});

export const submittedSchema = z.strictObject({
  ...base,
  type: z.literal("submitted"),
  mode: z.enum(["complete", "as_is"]),
  /** The offer whose draft was judged; absent when the run has no offer yet. */
  offerSeq: z.number().int().positive().optional(),
  result: z.enum(["blocked", "review", "settled"]),
  reasons: z.array(reasonSchema),
  /**
   * The judgment's findings on that draft, info included, and the answers they came from. Absent
   * when the contract has no judgment or the submit never reached it.
   */
  judgment: z
    .strictObject({
      judgedSeq: z.number().int().positive(),
      findings: z.array(recordedFindingSchema),
    })
    .optional(),
});

export const reviewedSchema = z.strictObject({
  ...base,
  // Only a person or an automated reviewer reviews, never the agent: a review is what turns a
  // run into a labeled case, and the case says which kind of reviewer labeled it.
  by: reviewerSchema,
  type: z.literal("reviewed"),
  action: z.enum(["approve", "correct", "reject"]),
  /** The offer the person saw: the agent's draft they approved, or their own correction. */
  offerSeq: z.number().int().positive().optional(),
  /** A verdict on each flag the person cleared. */
  verdicts: z.array(
    z.strictObject({
      checkId: z.string().min(1),
      path: z.array(z.string().min(1)).min(1),
      /** For a judgment flag, the questions it rests on, since several can share a path. */
      questions: z.array(z.string().min(1)).min(1).optional(),
      verdict: z.enum(["right", "wrong"]),
    }),
  ),
  /**
   * The person's own answers to the judgment's questions, by question id, given when they
   * review a judged run. Agreement with the model is measured one question at a time on these.
   */
  answers: z.record(z.string(), json).optional(),
  /** Each corrected field's value before and after, with an optional note. */
  changes: z.array(
    z.strictObject({
      field: z.string().min(1),
      before: json.optional(),
      after: json,
      note: z.string().min(1).optional(),
    }),
  ),
  /** Settles a correction despite a blocker; the case records it. */
  override: z.strictObject({ reason: z.string().min(1) }).optional(),
  /** Why a run was rejected. */
  reason: z.string().min(1).optional(),
  /**
   * Fields the reviewer didn't judge, though it approved or corrected the run: an automated
   * reviewer names those it has no right value for. The promotion case shows them beside that
   * reviewer's agreement, since auto would settle them unread.
   */
  unjudged: z.array(z.string().min(1)).optional(),
});

export const settledSchema = z.strictObject({
  ...base,
  type: z.literal("settled"),
  offerSeq: z.number().int().positive(),
  values: z.record(z.string(), json),
  via: z.strictObject({
    type: z.enum(["submitted", "reviewed"]),
    seq: z.number().int().positive(),
  }),
  /** Every run that settled together with this one as a chain, this one included. */
  chain: z.array(z.string().min(1)).min(2).optional(),
});

/**
 * A person's approval of one irreversible act that carries out this run's settled work: the
 * act's name, a hash of its exact payload, and every run whose settlement the payload draws on,
 * this one included. An act runs only under an approval whose hash is its payload's, and never
 * before each of those runs has settled. Only a person approves: an act can't be undone.
 */
export const actApprovedSchema = z.strictObject({
  ...base,
  by: personSchema,
  type: z.literal("act_approved"),
  act: z.string().min(1),
  payloadHash: hash,
  inputs: z.array(z.string().min(1)).min(1),
});

/**
 * One attempt at an approved act, under the approval it names by seq: what it did, or why it
 * failed. Recorded after the attempt, so the ledger holds every act that reached the outside
 * system.
 */
export const actPerformedSchema = z.strictObject({
  ...base,
  type: z.literal("act_performed"),
  act: z.string().min(1),
  payloadHash: hash,
  approvalSeq: z.number().int().positive(),
  result: z.discriminatedUnion("ok", [
    z.strictObject({ ok: z.literal(true), receipt: json.optional() }),
    z.strictObject({ ok: z.literal(false), error: z.string().min(1) }),
  ]),
});

/**
 * A replay's draft scored field by field against the accepted values of the case it replays.
 * An automated reviewer scores every field: `matched` (equal, or for a free field given with no
 * blocker or flag at it), `differed` (with the accepted value), or `new` when the case holds no
 * accepted value for it, as for a field a later version added. A person then judges only the
 * new fields, `right` or `wrong`, in a score of their own.
 */
export const replayScoredSchema = z
  .strictObject({
    ...base,
    type: z.literal("replay_scored"),
    by: reviewerSchema,
    /** The offer whose draft was scored. */
    offerSeq: z.number().int().positive(),
    fields: z
      .array(
        z.strictObject({
          field: z.string().min(1),
          outcome: z.enum(["matched", "differed", "new", "right", "wrong"]),
          /** For a field that differed, the case's accepted value. */
          accepted: json.optional(),
        }),
      )
      .min(1),
  })
  .superRefine((scored, ctx) => {
    const allowed =
      scored.by.kind === "automated" ? ["matched", "differed", "new"] : ["right", "wrong"];
    const seen = new Set<string>();
    scored.fields.forEach((score, i) => {
      if (!allowed.includes(score.outcome)) {
        ctx.addIssue({
          code: "custom",
          path: ["fields", i, "outcome"],
          message:
            scored.by.kind === "automated"
              ? "an automated score is matched, differed or new"
              : "a person judges a new field right or wrong",
        });
      }
      if ((score.accepted !== undefined) !== (score.outcome === "differed")) {
        ctx.addIssue({
          code: "custom",
          path: ["fields", i, "accepted"],
          message: "is given for a field that differed, and only then",
        });
      }
      if (seen.has(score.field)) {
        ctx.addIssue({ code: "custom", path: ["fields", i], message: "scores a field twice" });
      }
      seen.add(score.field);
    });
  });

export const ledgerEventSchema = z.discriminatedUnion("type", [
  runStartedSchema,
  lookupCalledSchema,
  offerMadeSchema,
  offerRefusedSchema,
  judgedSchema,
  submittedSchema,
  reviewedSchema,
  settledSchema,
  upstreamChangedSchema,
  actApprovedSchema,
  actPerformedSchema,
  replayScoredSchema,
]);
export type LedgerEvent = z.output<typeof ledgerEventSchema>;
export type LedgerEventOf<T extends LedgerEvent["type"]> = Extract<LedgerEvent, { type: T }>;

/** How much review a population gets: every run at assist, only flagged ones at auto. */
export const rungSchema = z.enum(["assist", "auto"]);
export type Rung = z.output<typeof rungSchema>;

/** What each action does to a rung: promote and demote move it, keep leaves it where it is. */
const MOVES = {
  promote: { from: "assist", to: "auto" },
  demote: { from: "auto", to: "assist" },
} as const;

/**
 * A person's decision about one population's rung, with their reason and the case they saw,
 * kept whole beside its hash so the evidence behind a decision can be read back exactly as it
 * was shown. Only a person decides: an automated reviewer can label runs, but never move a
 * population. Decisions are the only thing that changes a rung, so a population's rung is the
 * rung its latest decision left it at, and assist before any.
 */
export const decisionSchema = z
  .strictObject({
    type: z.literal("decided"),
    population: z.string().min(1),
    at,
    by: personSchema,
    action: z.enum(["promote", "keep", "demote"]),
    from: rungSchema,
    to: rungSchema,
    reason: z.string().min(1),
    case: z.strictObject({ hash, content: json }),
  })
  .superRefine((decision, ctx) => {
    if (parseReplayPopulation(decision.population) !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["population"],
        message: "is a replay population, which runs no live work and so has no rung",
      });
    }
    const move = decision.action === "keep" ? undefined : MOVES[decision.action];
    const fits =
      move === undefined
        ? decision.from === decision.to
        : decision.from === move.from && decision.to === move.to;
    if (!fits) {
      ctx.addIssue({
        code: "custom",
        path: ["to"],
        message:
          move === undefined
            ? "keep leaves the rung where it is"
            : `${decision.action} moves a population from ${move.from} to ${move.to}`,
      });
    }
    if (hashJson(decision.case.content) !== decision.case.hash) {
      ctx.addIssue({
        code: "custom",
        path: ["case", "hash"],
        message: "isn't the hash of the case's content",
      });
    }
  });
export type Decision = z.output<typeof decisionSchema>;

/** A decision as stored: numbered from 1 within its population, in the order it was made. */
export const storedDecisionSchema = z.intersection(
  decisionSchema,
  z.object({ seq: z.number().int().positive() }),
);
export type StoredDecision = Decision & { readonly seq: number };

/**
 * A fulfiller's qualification for one contract version: the generated evals replayed offline
 * through it, each case's recorded lookups served again, and how many of the accepted values it
 * reproduced. A cheaper fulfiller fills a contract only once it has reproduced every case; its
 * population then starts at assist like any other, with this result in its promotion case.
 * Kept per population, as decisions are, and never changed: a later replay is a new record.
 */
export const qualificationSchema = z
  .strictObject({
    type: z.literal("qualified"),
    /** The population the fulfiller's runs of this contract version fall in. */
    population: z.string().min(1),
    at,
    /** Who ran the replay: a person, or an automated actor such as CI. */
    by: reviewerSchema,
    contract: z.strictObject({ name: z.string().min(1), version: z.number().int().positive() }),
    fulfiller: z.strictObject({
      name: z.string().min(1),
      version: z.number().int().positive(),
      configHash: z.string().min(1),
    }),
    /**
     * The labeled cases replayed: how many, and a hash of which (each run id and review seq), so
     * the record names the eval set it was earned on.
     */
    cases: z.strictObject({ count: z.number().int().positive(), hash }),
    reproduced: z.number().int().nonnegative(),
    /** Each case it didn't reproduce: the fields that differed, or why it gave no values. */
    misses: z.array(
      z.strictObject({
        runId: z.string().min(1),
        reviewSeq: z.number().int().positive(),
        fields: z.array(z.string().min(1)),
        error: z.string().min(1).optional(),
      }),
    ),
  })
  .superRefine((qualification, ctx) => {
    if (parseReplayPopulation(qualification.population) !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["population"],
        message: "is a replay population; a qualification is for the fulfiller's live one",
      });
    }
    if (qualification.reproduced + qualification.misses.length !== qualification.cases.count) {
      ctx.addIssue({
        code: "custom",
        path: ["reproduced"],
        message: "with the misses, must account for every case replayed",
      });
    }
    qualification.misses.forEach((miss, i) => {
      if (miss.fields.length === 0 && miss.error === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["misses", i],
          message: "names the fields that differed, or the error that left none",
        });
      }
    });
  });
export type Qualification = z.output<typeof qualificationSchema>;

/** A qualification as stored: numbered from 1 within its population, in the order recorded. */
export const storedQualificationSchema = z.intersection(
  qualificationSchema,
  z.object({ seq: z.number().int().positive() }),
);
export type StoredQualification = Qualification & { readonly seq: number };

/** Whether a qualification lets its fulfiller fill the contract: every case reproduced. */
export function qualifies(qualification: Qualification): boolean {
  return (
    qualification.misses.length === 0 && qualification.reproduced === qualification.cases.count
  );
}

/**
 * One pass of a fulfiller's replay over captured cases, recorded under its replay population:
 * the replay runs it recorded, each with the case it fills again, and the cases it couldn't
 * replay, each with why. Replays never move a rung, so a record only adds to what a promotion
 * case shows. Kept per population and never changed, as qualifications are.
 */
export const replayRecordSchema = z
  .strictObject({
    type: z.literal("replayed"),
    /** The replay population: the fulfiller's live population with ` replay` at the end. */
    population: z.string().min(1),
    at,
    /** Who ran the replay: a person, or an automated actor such as CI. */
    by: reviewerSchema,
    /** The contract version the cases were replayed under. */
    contract: z.strictObject({ name: z.string().min(1), version: z.number().int().positive() }),
    fulfiller: z.strictObject({
      name: z.string().min(1),
      version: z.number().int().positive(),
      configHash: z.string().min(1),
    }),
    runs: z.array(
      z.strictObject({
        runId: z.string().min(1),
        of: z.strictObject({
          runId: z.string().min(1),
          reviewSeq: z.number().int().positive(),
          version: z.number().int().positive(),
        }),
      }),
    ),
    notReplayable: z.array(
      z.strictObject({
        runId: z.string().min(1),
        reviewSeq: z.number().int().positive(),
        version: z.number().int().positive(),
        reason: z.string().min(1),
      }),
    ),
  })
  .superRefine((record, ctx) => {
    if (parseReplayPopulation(record.population) === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["population"],
        message: "must be a replay population",
      });
    }
    if (record.runs.length + record.notReplayable.length === 0) {
      ctx.addIssue({ code: "custom", path: ["runs"], message: "names no case it tried" });
    }
  });
export type ReplayRecord = z.output<typeof replayRecordSchema>;

/** A replay record as stored: numbered from 1 within its population, in the order recorded. */
export const storedReplayRecordSchema = z.intersection(
  replayRecordSchema,
  z.object({ seq: z.number().int().positive() }),
);
export type StoredReplayRecord = ReplayRecord & { readonly seq: number };

/** An event as stored: numbered from 1 within its run, in the order it was appended. */
export const storedEventSchema = z.intersection(
  ledgerEventSchema,
  z.object({ seq: z.number().int().positive() }),
);
export type StoredEvent = LedgerEvent & { readonly seq: number };
export type StoredEventOf<T extends LedgerEvent["type"]> = LedgerEventOf<T> & {
  readonly seq: number;
};
