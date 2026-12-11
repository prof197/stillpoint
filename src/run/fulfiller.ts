import { z } from "zod";
import {
  type AnyContract,
  type Citations,
  type FieldName,
  type Fields,
  hashJson,
  isContract,
} from "../contract/index.ts";
import type {
  LookupCallResult,
  OfferInput,
  OfferResult,
  offerInputSchema,
  StartedRun,
  SubmitResult,
} from "../loop/index.ts";
import { type Cite, citationsFrom, type Readers, readersFor } from "./read.ts";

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

/** What a fulfiller written for its contract gets on each attempt, beside the run's input. */
export interface FulfillHelpers<
  C extends AnyContract,
  K extends FulfillerConfig = FulfillerConfig,
> {
  /**
   * The contract's lookups by name: `read.<name>(args)` calls one through the run, so its
   * result is recorded as a source, and returns the result its output schema parses. A failed
   * lookup throws. Usable only during this attempt.
   */
  readonly read: Readers<C["lookups"]>;
  /** The declared configuration, the same one hashed into the identity. */
  readonly config: K;
  /** Counted from 1. */
  readonly attempt: number;
  /** The attempt before this one, as `FulfillContext` gives it; undefined on the first. */
  readonly previous: Attempt | undefined;
  /** What start_run returned: the fields, the checks and the blocked-submit limit. */
  readonly run: StartedRun;
  /**
   * Calls a lookup and returns its result as recorded, with the source id it was recorded
   * under, for a citation `cite` can't give, such as one at a place inside the result.
   */
  lookup(name: C["lookups"][number]["name"], args: unknown): Promise<LookupCallResult>;
}

/** Values for some or all of the fields, as an offer sends them: offers add up across attempts. */
export type OfferValues<F extends Fields> = {
  readonly [K in FieldName<F>]?: z.input<F[K]["schema"]>;
};

/** What a fulfiller written for its contract returns: an offer, typed by the contract's fields. */
export interface ShortOffer<F extends Fields> {
  readonly values: OfferValues<F>;
  /**
   * Citations by the results `read` returned, by field: `{ taxCents: client }` cites the whole
   * source `read.client` returned `client` from. Only those very objects resolve, never a part
   * of one or a text or number, which `citations` cites by source id instead.
   */
  readonly cite?: Cite<F>;
  /**
   * Citations by path, each naming a recorded source and, optionally, a place inside it. They
   * add up with `cite`'s, field by field.
   */
  readonly citations?: Citations;
  /** Text found with the fulfiller's own tools, kept as a source it can cite, as its own word. */
  readonly supplied?: OfferInput["supplied"];
}

/**
 * A fulfiller written for one contract: `fulfill` takes the run's parsed input and the helpers,
 * and returns an offer typed by the contract's fields. Its identity follows the same rules as
 * any fulfiller's.
 */
export interface ContractFulfillerDefinition<
  C extends AnyContract,
  K extends FulfillerConfig = FulfillerConfig,
> extends Omit<FulfillerDefinition<z.output<C["input"]>, K>, "fulfill"> {
  readonly fulfill: (
    input: z.output<C["input"]>,
    helpers: FulfillHelpers<C, K>,
  ) => ShortOffer<C["fields"]> | Promise<ShortOffer<C["fields"]>>;
}

const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

/**
 * A fulfiller: the developer's function that fills a contract, given each attempt's context, and
 * the configuration it runs under.
 */
export function defineFulfiller<I = unknown, C extends FulfillerConfig = FulfillerConfig>(
  definition: FulfillerDefinition<I, C>,
): Fulfiller<I, C>;
/**
 * A fulfiller written for one contract, which comes first so its types are known before the
 * definition's `fulfill` is typed: TypeScript types a callback in an object literal before it
 * infers a type parameter from the rest of that literal. `fulfill` gets the run's input and
 * `read`, the contract's lookups by name, and returns values typed by its fields. It fills only
 * runs of this contract, at this version.
 */
export function defineFulfiller<C extends AnyContract, K extends FulfillerConfig = FulfillerConfig>(
  contract: C,
  definition: ContractFulfillerDefinition<C, K>,
): Fulfiller<z.output<C["input"]>, K>;
export function defineFulfiller(
  first: FulfillerDefinition | AnyContract,
  second?: ContractFulfillerDefinition<AnyContract>,
): AnyFulfiller {
  if (second === undefined) return defineFromContext(first as FulfillerDefinition);
  if (!isContract(first)) {
    throw new Error(
      `Fulfiller "${String(second.name)}": its contract must be one made by defineContract.`,
    );
  }
  const contract = first;
  const fulfill = second.fulfill;
  // Anything else is refused as defineFulfiller refuses any fulfill that isn't a function.
  if (typeof fulfill !== "function") return defineFromContext(second as FulfillerDefinition);
  return defineFromContext({
    ...second,
    fulfill: async (context) => {
      const { contract: started } = context.run;
      // Its reads and its values are typed by this contract; another's runs would break both.
      if (started.name !== contract.name || started.version !== contract.version) {
        throw new Error(
          `Fulfiller "${second.name}" fills ${contract.name} version ${contract.version}, not ${started.name} version ${started.version}.`,
        );
      }
      const lookup = (name: string, args: unknown) => context.lookup(name, args);
      const runId = context.run.runId;
      const offer = await fulfill(context.input, {
        read: readersFor(contract, runId, lookup),
        config: context.config,
        attempt: context.attempt,
        previous: context.previous,
        run: context.run,
        lookup,
      });
      // Anything but an object goes to the loop as it is, which refuses it as no offer.
      if (typeof offer !== "object" || offer === null) return offer as OfferInput;
      const { cite, citations, ...rest } = offer;
      return {
        ...rest,
        citations: citationsFrom(contract, runId, cite, citations),
      } as OfferInput;
    },
  });
}

function defineFromContext<I = unknown, C extends FulfillerConfig = FulfillerConfig>(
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
