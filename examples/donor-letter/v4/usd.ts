const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Whole cents as the letter must write them: `$1,000.00`, always with the cents. */
export function usd(cents: number): string {
  return dollars.format(cents / 100);
}
