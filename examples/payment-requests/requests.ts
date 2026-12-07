export interface Transfer {
  readonly from: string;
  readonly to: string;
  readonly cents: number;
}

export interface Request {
  readonly payer: string;
  readonly payee: string;
  readonly cents: number;
  readonly note: string;
}

/** Cents as dollars with two decimals and no separators: 22591 is "$225.91". */
export function dollars(cents: number): string {
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/**
 * Matches requests to transfers one to one, by payer, payee and amount, in any order: the
 * transfers no request matches, and the indexes of the requests that match no transfer, a
 * second request for one transfer included.
 */
export function matchRequests(
  transfers: readonly Transfer[],
  requests: readonly Omit<Request, "note">[],
): { readonly unrequested: Transfer[]; readonly unmatched: number[] } {
  const used = new Set<number>();
  const unrequested: Transfer[] = [];
  for (const transfer of transfers) {
    const index = requests.findIndex(
      (request, i) =>
        !used.has(i) &&
        request.payer === transfer.from &&
        request.payee === transfer.to &&
        request.cents === transfer.cents,
    );
    if (index === -1) unrequested.push(transfer);
    else used.add(index);
  }
  const unmatched = requests.flatMap((_, i) => (used.has(i) ? [] : [i]));
  return { unrequested, unmatched };
}
