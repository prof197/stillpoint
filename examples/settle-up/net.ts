export interface Transfer {
  readonly from: string;
  readonly to: string;
  readonly cents: number;
}

/**
 * Each person's net balance across the trips: the sum of their balance on every trip they were
 * on, in the order people first appear. Someone whose trips cancel out nets to zero and stays
 * listed, since they were on a trip.
 */
export function netBalances(
  trips: readonly { readonly balances: Readonly<Record<string, number>> }[],
): Record<string, number> {
  const net: Record<string, number> = {};
  for (const trip of trips) {
    for (const [person, cents] of Object.entries(trip.balances)) {
      net[person] = (net[person] ?? 0) + cents;
    }
  }
  return net;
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
