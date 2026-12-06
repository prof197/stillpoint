import type { OfferInput } from "../loop/index.ts";
import {
  defineFulfiller,
  type FulfillContext,
  type Fulfiller,
  type FulfillerConfig,
} from "./fulfiller.ts";

/**
 * One attempt's offer: fixed, or computed from the attempt's context when it must cite a source
 * id that only a lookup call returns, or answer the previous attempt's findings.
 */
export type ScriptStep<I = unknown> =
  | OfferInput
  | ((context: FulfillContext<I>) => OfferInput | Promise<OfferInput>);

export interface ScriptedOptions<I = unknown> {
  /** Attempt n offers step n; an attempt past the last step fails the run. */
  readonly steps: readonly ScriptStep<I>[];
  /** `scripted` by default. */
  readonly name?: string;
  /** 1 by default. */
  readonly version?: number;
  /** By default the steps themselves, a computed step standing as its function's source. */
  readonly config?: FulfillerConfig;
}

/**
 * A fulfiller that plays back a fixed sequence of offers, with no model: it drives the run
 * wrapper to each outcome in tests. Its default configuration is its script, so two different
 * scripts are two populations.
 */
export function scriptedFulfiller<I = unknown>(options: ScriptedOptions<I>): Fulfiller<I> {
  const { steps } = options;
  const name = options.name ?? "scripted";
  return defineFulfiller<I>({
    name,
    version: options.version ?? 1,
    source: import.meta.url,
    config: options.config ?? {
      // A computed step stands as its source text, so two scripts whose functions differ are
      // two populations, as two fixed scripts are. A function's closure isn't in its source, so
      // two steps reading different captured values still hash alike; pass `config` for those.
      steps: steps.map((step) =>
        typeof step === "function" ? step.toString() : (step as FulfillerConfig),
      ),
    },
    fulfill: (context) => {
      const step = steps[context.attempt - 1];
      if (step === undefined) {
        throw new Error(
          `Scripted fulfiller "${name}" has ${steps.length} steps, none for attempt ${context.attempt}.`,
        );
      }
      return typeof step === "function" ? step(context) : step;
    },
  });
}
