/**
 * The lower bound on agreement, worked out here rather than taken from a statistics package:
 * it's one quantile, and a dependency for it would outweigh the forty lines it takes.
 */

/** The confidence the case's bound is stated at, one-sided. */
export const CONFIDENCE = 0.95;

/**
 * The one-sided lower bound on a rate, at `CONFIDENCE`, from `agreed` of `clean`: the
 * Clopper-Pearson bound, the `1 - CONFIDENCE` quantile of Beta(agreed, clean - agreed + 1).
 * It's exact rather than a normal approximation, which would claim far too much from the small
 * counts a case starts with. Zero when none agreed; undefined when there's nothing to count.
 */
export function lowerBound(agreed: number, clean: number): number | undefined {
  if (!Number.isInteger(agreed) || !Number.isInteger(clean) || agreed < 0 || agreed > clean) {
    throw new Error(`${agreed} of ${clean} isn't a count of agreed runs`);
  }
  if (clean === 0) return undefined;
  if (agreed === 0) return 0;
  return betaQuantile(1 - CONFIDENCE, agreed, clean - agreed + 1);
}

/** The fewest clean runs, every one agreed, whose lower bound reaches `level`. */
export function cleanRunsFor(level: number): number {
  if (!(level > 0 && level < 1)) throw new Error(`${level} isn't an agreement level`);
  let runs = 1;
  while ((lowerBound(runs, runs) ?? 0) < level) runs += 1;
  return runs;
}

/** The x at which the regularized incomplete beta reaches p, by bisection: it rises in x. */
function betaQuantile(p: number, a: number, b: number): number {
  let low = 0;
  let high = 1;
  // Each step halves the interval; 60 take it below double precision's resolution near 1.
  for (let step = 0; step < 60; step++) {
    const mid = (low + high) / 2;
    if (regularizedBeta(mid, a, b) < p) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

/**
 * I_x(a, b), the regularized incomplete beta function, by its continued fraction (modified
 * Lentz), taken on whichever side of the mean it converges fast.
 */
export function regularizedBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const front = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x),
  );
  if (x < (a + 1) / (a + b + 2)) return (front * betaFraction(x, a, b)) / a;
  return 1 - (front * betaFraction(1 - x, b, a)) / b;
}

const TINY = 1e-300;

function betaFraction(x: number, a: number, b: number): number {
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let result = d;
  for (let m = 1; m <= 10_000; m++) {
    const even = (m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m));
    d = 1 + even * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + even / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    result *= d * c;
    const odd = -((a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1));
    d = 1 + odd * d;
    if (Math.abs(d) < TINY) d = TINY;
    c = 1 + odd / c;
    if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const delta = d * c;
    result *= delta;
    if (Math.abs(delta - 1) < 1e-15) return result;
  }
  throw new Error(`The incomplete beta at ${x} for (${a}, ${b}) didn't converge`);
}

const LANCZOS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313,
  -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6,
  1.5056327351493116e-7,
];

/** ln Γ(z) for z > 0, by the Lanczos approximation (g = 7), good to about 15 digits. */
function logGamma(z: number): number {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const shifted = z - 1;
  let sum = LANCZOS[0] ?? 0;
  for (let i = 1; i < LANCZOS.length; i++) sum += (LANCZOS[i] ?? 0) / (shifted + i);
  const t = shifted + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(sum);
}
