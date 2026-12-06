import net from "node:net";
import fc from "fast-check";
import { afterEach } from "vitest";

// Tests never reach the network or a model. Each attempt throws where it happens and is
// recorded, so a test that catches the error still fails afterwards.
const attempts: string[] = [];

function refuse(what: string): never {
  attempts.push(what);
  throw new Error(`Tests may not reach the network: ${what}`);
}

globalThis.fetch = (input: string | URL | Request) =>
  refuse(`fetch ${input instanceof Request ? input.url : String(input)}`);

// http, https, tls and most clients connect through net.Socket.
net.Socket.prototype.connect = function connect(): never {
  return refuse("socket connect");
};

afterEach(() => {
  if (attempts.length === 0) return;
  const seen = attempts.splice(0);
  throw new Error(`This test tried to reach the network: ${seen.join("; ")}`);
});

export function takeNetworkAttempts(): string[] {
  return attempts.splice(0);
}

// A fixed seed makes property tests, the evals and the committed coverage report come out the
// same on every run, so CI can fail on drift without flaking. FC_SEED explores other seeds;
// a failure prints the seed and path that reproduce it.
fc.configureGlobal({ seed: Number(process.env.FC_SEED ?? 20_261_205) });

// A git hook exports GIT_INDEX_FILE and friends, absolute in a worktree, and a test's own temp
// repository would inherit them and write into the checkout running the hook. Tests that run
// git build their repositories from scratch, so none of the caller's git state applies.
for (const name of Object.keys(process.env)) {
  if (name.startsWith("GIT_")) delete process.env[name];
}
