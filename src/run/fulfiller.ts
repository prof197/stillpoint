import { z } from "zod";
import { hashJson } from "../contract/index.ts";
import type {
  LookupCallResult,
  OfferInput,
  OfferResult,
  offerInputSchema,
  StartedRun,
  SubmitResult,
} from "../loop/index.ts";

/**
 * A fulfiller is the developer's own function that fills a contract, with the configuration it
 * runs under: its model, prompt and tools, as JSON. stillpoint never calls a model; it records
 * who filled each run, so runs group into populations by fulfiller and configuration.
 */

const configSchema = z.json();

/** A fulfiller's declared configuration: any JSON, hashed into its identity. */
export type FulfillerConfig = z.output<typeof configSchema>;

/**
 * Who filled a run, as the ledger records it. A change to the configuration changes the hash,
 * and so starts a new population; a change to the code is caught by the declared version.
 */
export interface FulfillerIdentity {
  readonly name: string;
  readonly version: number;
  readonly configHash: string;
}

/** One offer and submit by the wrapper: what the fulfiller sent and where it went. */
export interface Attempt {
  /** Counted from 1. */
  readonly number: number;
  /** The offer as the fulfiller returned it, after parsing. */
  readonly offer: z.output<typeof offerInputSchema>;
  readonly offerResult: OfferResult;
  readonly submit: SubmitResult;
}

/** What a fulfiller gets on each attempt. */
export interface FulfillContext<I = unknown, C extends FulfillerConfig = FulfillerConfig> {
  /** What start_run returned: the fields, the checks and the blocked-submit limit. */
  readonly run: StartedRun;
  /** The run's input, parsed by the contract's input schema. */
  readonly input: I;
  /** The declared configuration, the same one hashed into the identity. */
  readonly config: C;
  /** Counted from 1. */
  readonly attempt: number;
  /**
   * The attempt before this one, with its findings and the blocked submit's reasons; undefined
   * on the first. Offers add up into the run's draft, so a retry may send only the fields it
   * changes. A judgment runs at the submit, not the offer, so a judgment finding to revise
   * against is only in the submit's `revise` reasons, never in the offer's findings.
   */
  readonly previous: Attempt | undefined;
  /**
   * Calls one of the contract's lookups through the run, so its result is recorded as a source
   * the offer can cite by the returned `sourceId`. Usable only during this attempt.
   */
  lookup(name: string, args: unknown): Promise<LookupCallResult>;
}

export interface FulfillerDefinition<I = unknown, C extends FulfillerConfig = FulfillerConfig> {
  /** Lower snake case, so a population key that carries it stays readable. */
  readonly name: string;
  /**
   * Bumped by hand whenever the fulfiller's code changes. The check command holds each version
   * to a fingerprint of that code, as it does a contract's.
   */
  readonly version: number;
  /**
   * The defining module's URL: pass `import.meta.url`. Only the check command reads it; runs
   * never read source, so a deployment needn't ship it.
   */
  readonly source: string;
  readonly config: C;
  readonly fulfill: (context: FulfillContext<I, C>) => OfferInput | Promise<OfferInput>;
}

export interface Fulfiller<I = unknown, C extends FulfillerConfig = FulfillerConfig>
  extends FulfillerDefinition<I, C> {
  /** The hash of the name, version and configuration. */
  readonly configHash: string;
  readonly identity: FulfillerIdentity;
}

// biome-ignore lint/suspicious/noExplicitAny: any fulfiller, whatever its input and config
export type AnyFulfiller = Fulfiller<any, any>;

const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export function defineFulfiller<I = unknown, C extends FulfillerConfig = FulfillerConfig>(
  definition: FulfillerDefinition<I, C>,
): Fulfiller<I, C> {
  const fail = (problem: string): never => {
    throw new Error(`Fulfiller "${String(definition.name)}": ${problem}`);
  };
  if (typeof definition.name !== "string" || !NAME_PATTERN.test(definition.name)) {
    fail("its name must be lower snake case.");
  }
  if (!Number.isInteger(definition.version) || definition.version < 1) {
    fail("its version must be a positive integer.");
  }
  if (typeof definition.source !== "string" || !URL.canParse(definition.source)) {
    fail("its source must be the defining module's URL: pass import.meta.url.");
  }
  if (typeof definition.fulfill !== "function") fail("its fulfill must be a function.");
  const parsed = configSchema.safeParse(definition.config);
  if (!parsed.success) fail("its config must be JSON.");

  // A private, frozen copy: the hash describes the configuration the fulfiller runs under, so
  // a later change to the caller's object must not leave the two apart.
  const config = deepFreeze(structuredClone(definition.config));
  const { name, version } = definition;
  // No code goes into the hash: the declared version stands for the code, and the check
  // command holds it there.
  const configHash = hashJson({ name, version, config });
  const fulfiller = {
    name,
    version,
    source: definition.source,
    config,
    fulfill: definition.fulfill,
    configHash,
    identity: Object.freeze({ name, version, configHash }),
  };
  Object.defineProperty(fulfiller, BRAND, { value: true });
  return Object.freeze(fulfiller);
}

// A registered symbol, so a fulfiller is recognized even by another copy of stillpoint, as when
// the check command imports a project's fulfillers.
const BRAND = Symbol.for("stillpoint.fulfiller");

/** Whether a value was made by defineFulfiller, and so passed its checks. */
export function isFulfiller(value: unknown): value is AnyFulfiller {
  return typeof value === "object" && value !== null && Object.hasOwn(value, BRAND);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const member of Object.values(value)) deepFreeze(member);
    Object.freeze(value);
  }
  return value;
}
