/**
 * One contract's use of another's work: some of an upstream contract's fields, filled into this
 * contract's input under the dependency's key from the upstream runs a downstream run names. The
 * upstream contract is named, not imported, so a contract's version and fingerprint stay its
 * own; the loop that hosts both checks the name and the fields when it starts.
 */
export interface Dependency {
  /** The upstream contract's name. */
  readonly contract: string;
  /**
   * The upstream fields this contract reads. Only these are filled in, and only a correction to
   * one of them keeps a downstream run out of its population's evidence.
   */
  readonly fields: readonly string[];
  /**
   * Fan-in: a downstream run names several upstream runs here, filled in as a list in the order
   * named. Without it, the run names exactly one. How many to start is the caller's choice.
   */
  readonly many?: boolean;
  /**
   * Wait for each upstream run to settle before the downstream run may start; false by default.
   * Without it, the downstream run starts from the upstream runs' submitted offers once they
   * have no blockers, and the linked runs form one chain: one review if any of them needs a
   * person, each correction on the run that owns the field, and one settlement for the chain.
   * A step whose output is written to an outside system as soon as it settles sets it, unless
   * that write is declared an irreversible act, which always waits for its inputs to settle.
   */
  readonly requirePriorSettlement?: boolean;
}

/** A contract's dependencies, by the input key each one fills. */
export type Dependencies<Input> = {
  readonly [K in keyof Input & string]?: Dependency;
};

/** A dependency with its defaults applied, beside the input key it fills. */
export interface ResolvedDependency {
  readonly key: string;
  readonly contract: string;
  readonly fields: readonly string[];
  readonly many: boolean;
  readonly requirePriorSettlement: boolean;
}

/** A contract's dependencies with their defaults applied, in the order declared; none if none. */
export function dependenciesOf(contract: {
  readonly dependsOn?: Readonly<Record<string, Dependency | undefined>> | undefined;
}): ResolvedDependency[] {
  return Object.entries(contract.dependsOn ?? {}).flatMap(([key, dependency]) =>
    dependency === undefined
      ? []
      : [
          {
            key,
            contract: dependency.contract,
            fields: [...dependency.fields],
            many: dependency.many ?? false,
            requirePriorSettlement: dependency.requirePriorSettlement ?? false,
          },
        ],
  );
}
