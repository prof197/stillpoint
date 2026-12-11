import type { Trip } from "./data.ts";

export interface Transfer {
  readonly from: string;
  readonly to: string;
  readonly cents: number;
}

// Code-unit order rather than localeCompare, so the remainder lands on the same people on
// every machine whatever its locale.
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Splits one receipt into whole-cent shares. Everyone gets the amount divided by the number of
 * sharers, rounded down; the cents left over go one each to the first sharers in id order.
 * The shares always add up to the receipt, so balances built from them sum to exactly zero.
 */
export function shares(cents: number, sharedBy: readonly string[]): Map<string, number> {
  const people = [...new Set(sharedBy)].sort(byId);
  const base = Math.floor(cents / people.length);
  const remainder = cents - base * people.length;
  return new Map(people.map((person, index) => [person, base + (index < remainder ? 1 : 0)]));
}

/** What each person on the trip paid and what their shares come to, in the trip's order. */
export function paidAndShare(trip: Trip): Map<string, { paid: number; share: number }> {
  const totals = new Map(trip.people.map((person) => [person, { paid: 0, share: 0 }]));
  const at = (person: string) => {
    let entry = totals.get(person);
    if (entry === undefined) {
      entry = { paid: 0, share: 0 };
      totals.set(person, entry);
    }
    return entry;
  };
  for (const receipt of trip.receipts) {
    at(receipt.payer).paid += receipt.cents;
    for (const [person, share] of shares(receipt.cents, receipt.sharedBy)) {
      at(person).share += share;
    }
  }
  return totals;
}

/** Each person's balance: what they paid minus their share. Positive means they are owed. */
export function expectedBalances(trip: Trip): Record<string, number> {
  return Object.fromEntries(
    [...paidAndShare(trip)].map(([person, { paid, share }]) => [person, paid - share]),
  );
}

export function sumOf(balances: Readonly<Record<string, number>>): number {
  return Object.values(balances).reduce((sum, cents) => sum + cents, 0);
}

/**
 * The people left with a nonzero balance once every transfer is paid: a transfer moves its
 * payer's balance up and its recipient's down. Someone who appears only in a transfer starts
 * at zero, so paying a person with no balance leaves both sides unsettled.
 */
export function unsettled(
  balances: Readonly<Record<string, number>>,
  transfers: readonly Transfer[],
): { person: string; cents: number }[] {
  const left = new Map(Object.entries(balances));
  for (const { from, to, cents } of transfers) {
    left.set(from, (left.get(from) ?? 0) + cents);
    left.set(to, (left.get(to) ?? 0) - cents);
  }
  return [...left].filter(([, cents]) => cents !== 0).map(([person, cents]) => ({ person, cents }));
}
