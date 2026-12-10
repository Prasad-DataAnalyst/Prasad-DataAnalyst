/**
 * Monte Carlo draws that give the same numbers in both engines (R1, FR-MET-07, SAD decision D-36).
 * A reconciliation's ranges come from random draws, and the same settings and data must give the
 * same ranges in the browser and in the native engine, on any machine, so that a verifier can
 * reproduce a reported range. Everything here is built from 32-bit integer operations and IEEE 754
 * double arithmetic (+, -, *, /, square root), which both languages compute exactly alike, and the
 * logarithm and exponential of the exact-math module, which the native engine's geodesy.rs
 * computes in the same operations; montecarlo.rs does the same steps in the same order.
 *
 * - The generator is xoshiro128** (D. Blackman and S. Vigna, 2018): 128 bits of state, a period
 *   of 2^128 - 1 and 32-bit outputs.
 * - A stream is seeded from the settings' 32-bit seed and a key, such as a site's name, so each
 *   site's draws depend on the seed, its name and its own data only.
 * - Normal draws come from Marsaglia's polar method, which needs a logarithm and a square root
 *   but no sine or cosine; each accepted pair gives two draws.
 * - A lognormal draw keeps its mean: a rate of mean m whose uncertainty is plus or minus u percent
 *   at 95% confidence has a standard deviation of m·u/196, as a lognormal with σ² = ln(1 + (u/196)²).
 * - Percentiles interpolate between the sorted draws (R's and NumPy's default, type 7).
 */
import { exactExp, exactLog, exactLog1p } from '@tw/geo';

const GOLDEN = 0x9e3779b9;
const TWO_32 = 4294967296;
/** How many outputs a new stream discards, so that its first draws owe nothing to the seeding. */
const WARM_UP = 8;
/** The most choices `below` makes exactly: x·n stays below 2^53. */
export const MAX_CHOICES = 2 ** 21;

/** Murmur3's 32-bit finaliser: a bijection that spreads every input bit over the output. */
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** FNV-1a over a text's UTF-16 code units, from a given basis. */
function fnv1a(text: string, basis: number): number {
  let h = basis;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/** The spread of a lognormal draw: σ and σ²/2. */
export interface Spread {
  sigma: number;
  half: number;
}

/**
 * The spread of a rate whose uncertainty is plus or minus `u` percent at 95% confidence, u ≥ 0:
 * its standard deviation is u/196 of its mean. No uncertainty is no spread.
 */
export function spreadOf(u: number): Spread {
  const cv = u / 196;
  const s2 = exactLog1p(cv * cv);
  return { sigma: Math.sqrt(s2), half: s2 / 2 };
}

/** A stream of draws (see the module's notes). */
export class Draws {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;
  /** The second normal draw of the last accepted pair, until it is used. */
  private spare: number | null = null;

  /** The stream of a 32-bit seed and a key. */
  constructor(seed: number, key: string) {
    if (!Number.isInteger(seed) || seed < 0 || seed >= TWO_32) throw new RangeError('seed is not a 32-bit number');
    const a = fnv1a(key, 0x811c9dc5);
    const b = fnv1a(key, GOLDEN);
    this.s0 = fmix32(((seed + GOLDEN) >>> 0) ^ a);
    this.s1 = fmix32(((seed + Math.imul(2, GOLDEN)) >>> 0) ^ b);
    this.s2 = fmix32(((seed + Math.imul(3, GOLDEN)) >>> 0) ^ fmix32(a));
    this.s3 = fmix32(((seed + Math.imul(4, GOLDEN)) >>> 0) ^ fmix32(b));
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = GOLDEN;
    for (let i = 0; i < WARM_UP; i++) this.next();
  }

  /** A stream from a raw state, which must not be all zero; for checking the generator. */
  static fromState(state: readonly [number, number, number, number]): Draws {
    const d = new Draws(0, '');
    [d.s0, d.s1, d.s2, d.s3] = state.map((s) => s >>> 0) as [number, number, number, number];
    d.spare = null;
    return d;
  }

  /** The next 32-bit output, from 0 to 2^32 - 1. */
  next(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (this.s1 << 9) >>> 0;
    this.s2 = (this.s2 ^ this.s0) >>> 0;
    this.s3 = (this.s3 ^ this.s1) >>> 0;
    this.s1 = (this.s1 ^ this.s2) >>> 0;
    this.s0 = (this.s0 ^ this.s3) >>> 0;
    this.s2 = (this.s2 ^ t) >>> 0;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** A uniform draw strictly between 0 and 1: (x + 1/2) / 2^32, exactly. */
  uniform(): number {
    return (this.next() + 0.5) / TWO_32;
  }

  /** A whole number from 0 to n - 1, each as likely, for 1 ≤ n ≤ MAX_CHOICES. */
  below(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHOICES) throw new RangeError('n is out of range');
    return Math.floor((this.next() * n) / TWO_32);
  }

  /** A standard normal draw (Marsaglia's polar method). */
  normal(): number {
    if (this.spare !== null) {
      const z = this.spare;
      this.spare = null;
      return z;
    }
    for (;;) {
      const u = 2 * this.uniform() - 1;
      const v = 2 * this.uniform() - 1;
      const s = u * u + v * v;
      if (s < 1 && s > 0) {
        const f = Math.sqrt((-2 * exactLog(s)) / s);
        this.spare = v * f;
        return u * f;
      }
    }
  }

  /** A lognormal draw of mean `mean` and spread `spread`; no spread is the mean, with no draw. */
  lognormal(mean: number, spread: Spread): number {
    if (spread.sigma === 0) return mean;
    return mean * exactExp(spread.sigma * this.normal() - spread.half);
  }
}

/** The p-quantile, 0 ≤ p ≤ 1, of draws sorted in ascending order (type 7); NaN for none. */
export function percentile(sorted: Float64Array, p: number): number {
  const n = sorted.length;
  if (n === 0) return Number.NaN;
  const h = (n - 1) * p;
  const lo = Math.floor(h);
  const hi = Math.min(lo + 1, n - 1);
  const a = sorted[lo] as number;
  return a + (h - lo) * ((sorted[hi] as number) - a);
}

/** The 95% range of draws: their 2.5 and 97.5 percentiles. Sorts the draws in place. */
export function range95(draws: Float64Array): { low: number; high: number } {
  draws.sort();
  return { low: percentile(draws, 0.025), high: percentile(draws, 0.975) };
}
