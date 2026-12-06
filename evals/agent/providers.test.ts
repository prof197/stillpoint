import { createLoop, MemoryLedger, RunAttemptError, run } from "stillpoint";
import { afterEach, describe, expect, it } from "vitest";
import { NoOfferError, SUBMIT_TOOL } from "./agent.ts";
import { evalContract, readInputs } from "./contracts.ts";
import { ProviderError } from "./redact.ts";
import type { Provider } from "./results.ts";
import {
  asGeminiArgs,
  FAKE_KEY,
  FULFILLERS,
  type Move,
  provenOffer,
  scriptedFetch,
  TEST_MODELS,
  tempDir,
  testBudget,
  testDeps,
} from "./testing.ts";

// Each provider's fulfiller against a fake fetch that answers in the provider's documented
// shapes: the requests it builds, the replies it reads, what it bills and how it fails.

const entry = evalContract("invoice_from_po");
const { contract } = entry;
const input = readInputs(entry).find((candidate) => candidate.id === "job-004-first");
if (input === undefined) throw new Error("The invoice inputs have no job-004-first");

const PROVIDERS: readonly Provider[] = ["anthropic", "openai", "google"];

const ERROR_BODIES: Readonly<Record<Provider, unknown>> = {
  anthropic: { type: "error", error: { type: "invalid_request_error", message: "bad request" } },
  openai: { error: { message: "bad request", type: "invalid_request_error", code: null } },
  google: { error: { code: 400, message: "bad request", status: "INVALID_ARGUMENT" } },
};

const KEY_HEADERS: Readonly<Record<Provider, [string, string]>> = {
  anthropic: ["x-api-key", FAKE_KEY],
  openai: ["authorization", `Bearer ${FAKE_KEY}`],
  google: ["x-goog-api-key", FAKE_KEY],
};

let remove = () => {};
afterEach(() => remove());

function setUp(provider: Provider, moves: readonly Move[]) {
  const temp = tempDir();
  remove = temp.remove;
  const fake = scriptedFetch(provider, moves);
  const budget = testBudget(temp.dir);
  const fulfiller = FULFILLERS[provider](TEST_MODELS[provider], testDeps(fake, budget));
  const loop = createLoop({
    ledger: new MemoryLedger(),
    contracts: [contract],
    now: () => "2026-12-01T09:00:00Z",
    newRunId: () => "run-1",
  });
  return { fake, budget, fill: () => run(contract, input?.input, fulfiller, { api: loop }) };
}

async function failure(fill: () => Promise<unknown>): Promise<unknown> {
  try {
    await fill();
  } catch (error) {
    expect(error).toBeInstanceOf(RunAttemptError);
    return (error as RunAttemptError).cause;
  }
  throw new Error("The run didn't fail");
}

for (const provider of PROVIDERS) {
  describe(`the ${provider} fulfiller`, () => {
    const submit = async (values?: Record<string, unknown>) => {
      const proof = await provenOffer(contract, input);
      const offer = { ...proof.offer, values: { ...proof.offer.values, ...values } };
      const args = provider === "google" ? asGeminiArgs(contract, offer) : offer;
      return { proof, call: { name: SUBMIT_TOOL, args } };
    };

    it("makes the lookups, submits the offer, and sends the key only in its header", async () => {
      const { proof, call } = await submit();
      const { fake, budget, fill } = setUp(provider, [
        { calls: proof.calls, usage: { input: 1_000, output: 200 } },
        { calls: [call], usage: { input: 3_000, output: 500 } },
      ]);
      const outcome = await fill();

      expect(outcome.submit.result).toBe("review");
      expect(outcome.submit.blockedSubmits).toBe(0);
      expect(outcome.attempts.at(-1)?.offer).toMatchObject(proof.offer);
      expect(fake.sent).toHaveLength(2);
      const [header, value] = KEY_HEADERS[provider];
      for (const sent of fake.sent) {
        expect(sent.headers[header]).toBe(value);
        expect(sent.url).not.toContain(FAKE_KEY);
        expect(JSON.stringify(sent.body)).not.toContain(FAKE_KEY);
      }
      const lines = budget.lines();
      expect(lines.map((line) => [line.inputTokens, line.outputTokens])).toEqual([
        [1_000, 200],
        [3_000, 500],
      ]);
      expect(lines.every((line) => line.runId === "run-1")).toBe(true);
    });

    it("sends back what the model said, reasoning included, with each call's result", async () => {
      const { proof, call } = await submit();
      const { fake, fill } = setUp(provider, [{ calls: proof.calls }, { calls: [call] }]);
      await fill();
      const second = fake.sent[1]?.body as Record<string, unknown>;
      const text = JSON.stringify(second);
      switch (provider) {
        case "anthropic": {
          const messages = second.messages as { role: string; content: unknown }[];
          expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
          expect(text).toContain('"signature":"signature-1"');
          expect(text).toContain('"tool_use_id":"toolu_1_0"');
          break;
        }
        case "openai":
          expect(text).toContain('"encrypted_content":"encrypted-1"');
          expect(text).toContain('"type":"function_call_output","call_id":"call_1_0"');
          expect(second.store).toBe(false);
          break;
        case "google":
          expect(text).toContain('"thoughtSignature":"thought-1"');
          expect(text).toContain('"functionResponse":{"id":"gc_1_0"');
          break;
      }
      // Every lookup result went back with the source id the offer cites.
      for (const lookup of contract.lookups) expect(text).toContain(`${lookup.name}-`);
    });

    it("feeds a blocked offer's findings back and continues the conversation", async () => {
      const { proof, call } = await submit();
      const wrong = await submit({ totalCents: 1 });
      const { fake, fill } = setUp(provider, [
        { calls: proof.calls },
        { calls: [wrong.call] },
        { calls: [call] },
      ]);
      const outcome = await fill();
      expect(outcome.attempts).toHaveLength(2);
      expect(outcome.submit.result).toBe("review");
      const third = JSON.stringify(fake.sent[2]?.body);
      expect(third).toContain("The offer was blocked");
      expect(third).toContain("total_is_subtotal_plus_freight");
      // The conversation went on: the first request's input is still there.
      expect(third).toContain(`Run run-1. The input:`);
    });

    it("reports an error reply as a provider error, and records no spend", async () => {
      const { fake, budget, fill } = setUp(provider, [
        { status: 400, body: ERROR_BODIES[provider] },
      ]);
      const cause = await failure(fill);
      expect(cause).toBeInstanceOf(ProviderError);
      expect((cause as ProviderError).message).toContain("HTTP 400");
      expect((cause as ProviderError).message).toContain("bad request");
      expect((cause as ProviderError).retryable).toBe(false);
      expect(fake.sent).toHaveLength(1);
      expect(budget.lines()).toEqual([]);
    });

    it("marks HTTP 429 and 5xx as worth another try", async () => {
      for (const status of [429, 500, 503]) {
        const { fill } = setUp(provider, [{ status, body: ERROR_BODIES[provider] }]);
        const cause = await failure(fill);
        expect((cause as ProviderError).retryable).toBe(true);
        remove();
      }
    });

    it("counts a reply that doesn't match the API at its worst case", async () => {
      const { budget, fill } = setUp(provider, [{ status: 200, body: { unexpected: true } }]);
      const cause = await failure(fill);
      expect(cause).toBeInstanceOf(ProviderError);
      expect((cause as ProviderError).message).toContain("doesn't match the API");
      expect((cause as ProviderError).retryable).toBe(true);
      const [line] = budget.lines();
      expect(line?.outputTokens).toBeGreaterThanOrEqual(TEST_MODELS[provider].maxTokens);
    });

    it("keeps the key out of a network error that echoes it", async () => {
      const { budget, fill } = setUp(provider, [
        { throws: `connect failed for ${FAKE_KEY} at https://example.com/?key=${FAKE_KEY}` },
      ]);
      const cause = await failure(fill);
      expect((cause as ProviderError).retryable).toBe(true);
      expect(String((cause as Error).message)).not.toContain(FAKE_KEY);
      expect(JSON.stringify(budget.lines())).not.toContain(FAKE_KEY);
    });

    it("fails as the agent's own when the model refuses", async () => {
      const { fill } = setUp(provider, [{ text: "I can't help with that.", stop: "refusal" }]);
      expect(await failure(fill)).toBeInstanceOf(NoOfferError);
    });

    it("stops when no offer comes within its turns", async () => {
      const moves = Array.from({ length: TEST_MODELS[provider].maxTurns }, () => ({
        text: "Thinking it over.",
      }));
      const { fake, fill } = setUp(provider, moves);
      const cause = await failure(fill);
      expect(cause).toBeInstanceOf(NoOfferError);
      expect(fake.sent).toHaveLength(TEST_MODELS[provider].maxTurns);
    });

    it("refuses to call without a key, sending nothing", async () => {
      const temp = tempDir();
      remove = temp.remove;
      const fake = scriptedFetch(provider, []);
      const fulfiller = FULFILLERS[provider](
        TEST_MODELS[provider],
        testDeps(fake, testBudget(temp.dir), ""),
      );
      const loop = createLoop({
        ledger: new MemoryLedger(),
        contracts: [contract],
        now: () => "2026-12-01T09:00:00Z",
        newRunId: () => "run-1",
      });
      const cause = await failure(() => run(contract, input.input, fulfiller, { api: loop }));
      expect((cause as ProviderError).message).toContain("isn't set");
      expect(fake.sent).toHaveLength(0);
    });
  });
}
