/**
 * The Monte Carlo draws, bit for bit, as __fixtures__/montecarlo-vectors.json holds them. The native
 * engine's montecarlo.rs is held to the same file, so both engines make the same draws. After a
 * deliberate change to the draws, write the file again with TW_UPDATE_VECTORS=1 and check that
 * both engines agree. The statistical checks run here alone: the bits are the same in both.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '@tw/io';
import { Draws, MAX_CHOICES, percentile, range95, spreadOf } from './montecarlo';

const FILE = new URL('./__fixtures__/montecarlo-vectors.json', import.meta.url);
const VIEW = new DataView(new ArrayBuffer(8));

function bits(x: number): string {
  VIEW.setFloat64(0, x);
  return VIEW.getBigUint64(0).toString(16).padStart(16, '0');
}

/** Seeds and keys: the extremes of the seed, an empty key, and keys beyond ASCII. */
const STREAMS: [number, string][] = [
  [1, 'North'],
  [1, 'South'],
  [2, 'North'],
  [0, ''],
  [4_294_967_295, 'Wellpad 7'],
  [123_456_789, 'Ærøskøbing compressor'],
  [42, 'Site \u{1F6E2} 9'],
  [42, 'é'],
  [42, 'é'],
];

/** Means and uncertainties of lognormal draws, the first with no spread. */
const LOGNORMALS: [number, number][] = [
  [3.5, 0],
  [0.8, 30],
  [1250, 87],
  [0.004, 1000],
  [62, 4.5],
];

const CHOICES = [1, 2, 7, 1000, MAX_CHOICES];

function build(): unknown {
  const streams = STREAMS.map(([seed, key]) => {
    const d = new Draws(seed, key);
    const outputs = Array.from({ length: 6 }, () => d.next());
    const uniforms = Array.from({ length: 4 }, () => bits(d.uniform()));
    // An odd number, so that a spare normal waits through the choices for the first lognormal.
    const normals = Array.from({ length: 7 }, () => bits(d.normal()));
    const choices = CHOICES.map((n) => d.below(n));
    const lognormals = LOGNORMALS.map(([mean, u]) => bits(d.lognormal(mean, spreadOf(u))));
    return { seed, key, outputs, uniforms, normals, choices, lognormals };
  });
  const spreads = [0, 1e-9, 0.5, 30, 100, 196, 1000].map((u) => {
    const s = spreadOf(u);
    return [bits(u), bits(s.sigma), bits(s.half)];
  });
  const ps = [0, 0.025, 0.1, 0.5, 0.9, 0.975, 1];
  const percentiles = [1, 2, 10, 1001].map((n) => {
    const d = new Draws(n, 'percentiles');
    const sorted = Float64Array.from({ length: n }, () => d.lognormal(10, spreadOf(50))).sort();
    return { sorted: [...sorted].map(bits), p: ps.map(bits), values: ps.map((p) => bits(percentile(sorted, p))) };
  });
  return {
    note: 'Written by src/methane/montecarlo.test.ts with TW_UPDATE_VECTORS=1; read by montecarlo.rs.',
    lognormals: LOGNORMALS.map(([mean, u]) => [bits(mean), bits(u)]),
    streams,
    spreads,
    percentiles,
    digest: digest(),
  };
}

/** 20,000 lognormal draws of one stream: their SHA-256 as little-endian doubles, mean and range. */
function digest(): Record<string, unknown> {
  const [seed, key, mean, u, count] = [4_294_967_295, 'Wellpad 7', 12.5, 40, 20_000];
  const d = new Draws(seed, key);
  const spread = spreadOf(u);
  const xs = Float64Array.from({ length: count }, () => d.lognormal(mean, spread));
  const bytes = new Uint8Array(count * 8);
  const view = new DataView(bytes.buffer);
  xs.forEach((x, i) => view.setFloat64(i * 8, x, true));
  const total = xs.reduce((s, x) => s + x, 0);
  const { low, high } = range95(xs);
  return {
    seed,
    key,
    mean: bits(mean),
    uncertainty: bits(u),
    count,
    sha256: sha256Hex(bytes),
    'mean of draws': bits(total / count),
    low: bits(low),
    high: bits(high),
  };
}

describe('the Monte Carlo draws', () => {
  it('give the bits of the shared vectors, which the native engine gives too', () => {
    const built = build();
    if (process.env['TW_UPDATE_VECTORS'] === '1') writeFileSync(FILE, `${JSON.stringify(built)}\n`);
    expect(built).toEqual(JSON.parse(readFileSync(FILE, 'utf8')));
  });

  it('come from xoshiro128**, as its reference implementation gives from the state 1, 2, 3, 4', () => {
    const d = Draws.fromState([1, 2, 3, 4]);
    expect(Array.from({ length: 10 }, () => d.next())).toEqual([
      11520, 0, 5927040, 70819200, 2031721883, 1637235492, 1287239034, 3734860849, 3729100597, 4258142804,
    ]);
  });

  it('depend on the seed and on every UTF-16 code unit of the key, and only on them', () => {
    const first = (seed: number, key: string) => {
      const d = new Draws(seed, key);
      return [d.next(), d.next()];
    };
    expect(first(1, 'North')).toEqual(first(1, 'North'));
    expect(first(1, 'North')).not.toEqual(first(2, 'North'));
    expect(first(1, 'North')).not.toEqual(first(1, 'north'));
    expect(first(42, 'é')).not.toEqual(first(42, 'é'));
    expect(() => new Draws(-1, 'North')).toThrow(RangeError);
    expect(() => new Draws(2 ** 32, 'North')).toThrow(RangeError);
    expect(() => new Draws(1.5, 'North')).toThrow(RangeError);
  });

  it('give uniform draws strictly between 0 and 1, and choices of equal chance', () => {
    const d = new Draws(9, 'uniform');
    let [sum, min, max] = [0, 1, 0];
    for (let i = 0; i < 200_000; i++) {
      const x = d.uniform();
      sum += x;
      min = Math.min(min, x);
      max = Math.max(max, x);
    }
    expect(min).toBeGreaterThan(0);
    expect(max).toBeLessThan(1);
    expect(sum / 200_000).toBeCloseTo(0.5, 2);
    const counts = new Array<number>(7).fill(0);
    for (let i = 0; i < 70_000; i++) {
      const k = d.below(7);
      counts[k] = (counts[k] ?? 0) + 1;
    }
    for (const c of counts) expect(Math.abs(c - 10_000)).toBeLessThan(500);
    expect(() => d.below(0)).toThrow(RangeError);
    expect(() => d.below(MAX_CHOICES + 1)).toThrow(RangeError);
  });

  it('give standard normal draws', () => {
    const d = new Draws(3, 'normal');
    const n = 400_000;
    let [sum, squares, inside] = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const z = d.normal();
      sum += z;
      squares += z * z;
      if (Math.abs(z) < 1.959964) inside++;
    }
    expect(Math.abs(sum / n)).toBeLessThan(0.005);
    expect(Math.abs(squares / n - 1)).toBeLessThan(0.01);
    expect(Math.abs(inside / n - 0.95)).toBeLessThan(0.002);
  });

  it('give lognormal draws that keep the mean, with the spread a ±% uncertainty at 95% confidence states', () => {
    const d = new Draws(5, 'lognormal');
    const [mean, u, n] = [10, 50, 400_000];
    const spread = spreadOf(u);
    const xs = Float64Array.from({ length: n }, () => d.lognormal(mean, spread));
    const average = xs.reduce((s, x) => s + x, 0) / n;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - average) ** 2, 0) / (n - 1));
    expect(Math.abs(average / mean - 1)).toBeLessThan(0.003);
    expect(Math.abs(sd / ((mean * u) / 196) - 1)).toBeLessThan(0.02);
    // The 95% range of a lognormal: exp(μ ± 1.96σ), μ = ln(mean) − σ²/2.
    const { low, high } = range95(xs);
    const mu = Math.log(mean) - spread.half;
    expect(low / Math.exp(mu - 1.959964 * spread.sigma)).toBeCloseTo(1, 2);
    expect(high / Math.exp(mu + 1.959964 * spread.sigma)).toBeCloseTo(1, 2);
    expect(xs.every((x) => x > 0)).toBe(true);
  });

  it('take no draw for a rate with no spread', () => {
    const [a, b] = [new Draws(7, 'North'), new Draws(7, 'North')];
    expect(a.lognormal(5, spreadOf(0))).toBe(5);
    expect(a.next()).toBe(b.next());
    expect(spreadOf(0)).toEqual({ sigma: 0, half: 0 });
  });

  it('give percentiles between the sorted draws, as R and NumPy do by default', () => {
    expect(percentile(new Float64Array(), 0.5)).toBeNaN();
    expect(percentile(Float64Array.of(3), 0.975)).toBe(3);
    const xs = Float64Array.of(1, 2, 3, 4);
    expect(percentile(xs, 0.5)).toBe(2.5);
    expect(percentile(xs, 0)).toBe(1);
    expect(percentile(xs, 1)).toBe(4);
    const unsorted = Float64Array.of(4, 1, 3, 2);
    expect(range95(unsorted)).toEqual({ low: 1 + 3 * 0.025, high: 3 + (3 * 0.975 - 2) });
    expect([...unsorted]).toEqual([1, 2, 3, 4]);
  });
});
