import net from "node:net";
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
