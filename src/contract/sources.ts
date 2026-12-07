/**
 * Something that happened and can be cited. A lookup source was served and recorded by
 * stillpoint, so the agent can't alter it; so was an upstream source, the values an upstream
 * run gave for the fields a dependency reads. A supplied source is text the agent passed in,
 * kept and citable but only as the agent's word.
 */
export type Source =
  | {
      readonly id: string;
      readonly kind: "lookup";
      readonly lookup: string;
      readonly args: unknown;
      readonly content: unknown;
    }
  | {
      readonly id: string;
      readonly kind: "upstream";
      /** The dependency, by the input key it fills. */
      readonly dependency: string;
      readonly runId: string;
      /** The upstream values of the fields the dependency reads, by field name. */
      readonly content: unknown;
    }
  | { readonly id: string; readonly kind: "supplied"; readonly content: string };

/**
 * Where a value comes from: a source recorded in this run and, optionally, a place inside its
 * content (`lines.2.unitCents`). Without `at`, the whole content is cited.
 */
export interface Citation {
  readonly source: string;
  // Explicitly undefined as well as absent, so a citation parsed by Zod (whose optional keys
  // may hold undefined) is a Citation as it stands.
  readonly at?: string | undefined;
}

/**
 * Citations by path. An extracted value is cited at its own path (`donorName`,
 * `lines.0.quantity`); a derived value counts as cited when its path or any path above it
 * (`items.0`, `items`) has a citation.
 */
export type Citations = Readonly<Record<string, readonly Citation[]>>;

/** What a run has gathered by the time its offer is checked. */
export interface RunContext<I = unknown> {
  readonly input: I;
  /** ISO 8601. Checks read this, never the clock, so replay gives the same findings. */
  readonly startedAt: string;
  readonly sources: readonly Source[];
  /**
   * The judgment's answers for this draft, recorded before validation reads them. Given only at
   * a submit with nothing blocking, never on a person's correction; without them the judgment
   * stage doesn't run.
   */
  readonly answers?: Readonly<Record<string, unknown>> | undefined;
}
