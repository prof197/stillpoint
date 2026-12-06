import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { costOf, type PriceTable, priceOf } from "./prices.ts";
import { type Provider, providerSchema } from "./results.ts";

/**
 * The spend cap, and the log it's held to. The cap is a constant rather than a flag so that no
 * command line can raise it: raising it is a code change, reviewed like any other.
 */
export const SPEND_CAP_USD = 40;

export const SPEND_FILE = new URL("./spend.jsonl", import.meta.url);

/**
 * The worst case of one call's input, in tokens, from its request body. Every provider here
 * tokenizes bytes (byte-level BPE, or SentencePiece with byte fallback), so no token stands for
 * less than one byte of the text it encodes: the text's tokens are at most its UTF-8 bytes. The
 * body holds all of that text, escaped, so it is at least as long. What the body doesn't hold is
 * what the provider wraps around it, such as a tool-use preamble, role markers and reasoning
 * carried back as an opaque signature, which runs to a few hundred tokens in practice. Doubling
 * the bytes and adding 8,192 tokens covers that many times over.
 */
export function inputTokenBound(bodyBytes: number): number {
  return 2 * bodyBytes + 8_192;
}

/** One model call as the log keeps it, a line of `spend.jsonl`. */
export const spendLineSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  provider: providerSchema,
  model: z.string().min(1),
  runId: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().finite(),
});
export type SpendLine = z.output<typeof spendLineSchema>;

/** A call the cap refused before it was sent. */
export class SpendCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpendCapError";
  }
}

export interface CallBound {
  readonly provider: Provider;
  readonly model: string;
  readonly bodyBytes: number;
  /** The most output tokens the call can be billed for: its max tokens, reasoning included. */
  readonly outputTokens: number;
}

export interface BudgetOptions {
  /** The append-only spend log; created on the first call it records. */
  readonly log: string | URL;
  /** Read on every call, so a corrected price applies without a restart. */
  readonly prices: () => PriceTable;
  readonly now: () => string;
}

/**
 * Holds every model call to the cap. Before a call, `allow` prices its worst case and refuses it
 * if the log's spend so far plus that could pass the cap; after it, `record` appends what the
 * reply says it used. The log is read again before each call, so a second process, or a run
 * resumed after a crash, can't spend what an earlier one already did.
 */
export class Budget {
  readonly #options: BudgetOptions;
  readonly #mine: SpendLine[] = [];
  /** Set when a call cost more than its worst case: every later call is refused. */
  #broken: string | undefined;

  constructor(options: BudgetOptions) {
    this.#options = options;
  }

  /** Every call the log holds, oldest first. A line that doesn't parse refuses all spending. */
  lines(): SpendLine[] {
    const path = this.#options.log;
    if (!existsSync(path)) return [];
    const text = readFileSync(path, "utf8");
    return text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line, index) => {
        let data: unknown;
        try {
          data = JSON.parse(line);
        } catch {
          throw new SpendCapError(`${String(path)}:${index + 1}: not JSON; nothing is spent`);
        }
        const parsed = spendLineSchema.safeParse(data);
        if (!parsed.success) {
          throw new SpendCapError(
            `${String(path)}:${index + 1}: not a spend line; nothing is spent`,
          );
        }
        return parsed.data;
      });
  }

  /** What the log says has been spent, in US dollars. */
  spent(): number {
    return this.lines().reduce((sum, line) => sum + line.costUsd, 0);
  }

  /** A call's worst case in tokens and dollars. Throws if the model has no price. */
  worstCase(bound: CallBound): { inputTokens: number; outputTokens: number; costUsd: number } {
    const price = priceOf(this.#options.prices(), bound.provider, bound.model);
    const tokens = { input: inputTokenBound(bound.bodyBytes), output: bound.outputTokens };
    return {
      inputTokens: tokens.input,
      outputTokens: tokens.output,
      costUsd: costOf(price, tokens),
    };
  }

  /**
   * Allows a call only if spending its worst case can't pass the cap; otherwise throws
   * SpendCapError and the caller sends nothing. Returns the worst case it allowed.
   */
  allow(bound: CallBound): number {
    if (this.#broken !== undefined) throw new SpendCapError(this.#broken);
    const worst = this.worstCase(bound).costUsd;
    const spent = this.spent();
    if (spent + worst > SPEND_CAP_USD) {
      throw new SpendCapError(
        `spend cap: $${spent.toFixed(4)} spent and this call could cost $${worst.toFixed(4)}, ` +
          `which could pass the $${SPEND_CAP_USD.toFixed(2)} cap`,
      );
    }
    return worst;
  }

  /**
   * Appends one call to the log, priced at the table's list prices, and returns the line. A
   * call billed past the worst case `allow` priced shows the bound was wrong, so the budget
   * refuses every call after it.
   */
  record(call: {
    readonly provider: Provider;
    readonly model: string;
    readonly runId: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly allowedUsd?: number;
  }): SpendLine {
    const price = priceOf(this.#options.prices(), call.provider, call.model);
    const line = spendLineSchema.parse({
      at: this.#options.now(),
      provider: call.provider,
      model: call.model,
      runId: call.runId,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      costUsd: costOf(price, { input: call.inputTokens, output: call.outputTokens }),
    });
    const path = this.#options.log;
    mkdirSync(dirname(typeof path === "string" ? path : fileURLToPath(path)), { recursive: true });
    appendFileSync(path, `${JSON.stringify(line)}\n`);
    this.#mine.push(line);
    if (call.allowedUsd !== undefined && line.costUsd > call.allowedUsd) {
      this.#broken =
        `spend cap: a ${call.provider}/${call.model} call cost $${line.costUsd.toFixed(4)}, ` +
        `more than its worst case of $${call.allowedUsd.toFixed(4)}; no more calls until the bound is fixed`;
    }
    return line;
  }

  /** What this process's calls for one run used, from the lines it appended. */
  ofRun(runId: string): { inputTokens: number; outputTokens: number; costUsd: number } {
    return this.#mine
      .filter((line) => line.runId === runId)
      .reduce(
        (sum, line) => ({
          inputTokens: sum.inputTokens + line.inputTokens,
          outputTokens: sum.outputTokens + line.outputTokens,
          costUsd: sum.costUsd + line.costUsd,
        }),
        { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      );
  }
}
