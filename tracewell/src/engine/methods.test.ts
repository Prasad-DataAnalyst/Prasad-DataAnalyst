/**
 * The register of calculation methods (FR-PRC-05, SAD decision D-42): its file is read and checked
 * as the engine reads it, and every function case runs through this engine's own function. The
 * native engine's tests run the same cases through its functions (methods.rs), and the conformance
 * suite runs the dataset cases through the protocol of both engines.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ellipsoid,
  fromGeocentric,
  helmert,
  lambertConic2,
  lccForward,
  lccReverse,
  tmForward,
  tmReverse,
  toGeocentric,
  transverseMercator,
  type Ellipsoid,
} from '@tw/geo';
import {
  Draws,
  Reconciler,
  RunReadings,
  bearingOf,
  nearestOf,
  percentile,
  planeAt,
  runStateOf,
  spreadOf,
  type MeasuredRate,
} from '@tw/methane';
import {
  METHOD_CATEGORIES,
  METHOD_FUNCTIONS,
  type CellValue,
  type FunctionCase,
  type JsonValue,
  type MethodFunction,
  type RunCondition,
} from '@tw/model';
import { timeMs } from '@tw/steps';
import { SplitOf, checkSplit, splitRow } from './compared-split';
import { TallyOf, agrees, checkPair, percentOf } from './compared-values';
import { METHOD_REGISTER, listMethods, loadMethodRegister } from './methods';
import { healthScore } from './queries';

const FILE_TEXT = readFileSync(new URL('./methods-2026.13.json', import.meta.url), 'utf8');

type Input = { readonly [k: string]: JsonValue };
type Outputs = Record<string, number | number[] | null>;

const D2R = Math.PI / 180;

function asObject(v: JsonValue | undefined, what: string): Input {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v))
    throw new Error(`${what} is not an object.`);
  return v;
}

function asList(v: JsonValue | undefined, what: string): JsonValue[] {
  if (!Array.isArray(v)) throw new Error(`${what} is not a list.`);
  return v;
}

function num(input: Input, key: string): number {
  const v = input[key];
  if (typeof v !== 'number') throw new Error(`The input ${key} is not a number.`);
  return v;
}

function flag(input: Input, key: string): boolean {
  const v = input[key];
  if (typeof v !== 'boolean') throw new Error(`The input ${key} is not true or false.`);
  return v;
}

function numbers(input: Input, key: string): number[] {
  return asList(input[key], key).map((v) => {
    if (typeof v !== 'number') throw new Error(`The input ${key} holds something other than numbers.`);
    return v;
  });
}

function stateOf(input: Input): [number, number, number, number] {
  const s = numbers(input, 'state');
  if (s.length !== 4) throw new Error('The input state is not four numbers.');
  return s as [number, number, number, number];
}

/** An ellipsoid by its semi-major axis and its inverse flattening or semi-minor axis, as EPSG gives it. */
function ellipsoidOf(input: Input): Ellipsoid {
  const e = asObject(input['ellipsoid'], 'The input ellipsoid');
  const a = num(e, 'a');
  return ellipsoid(a, 'invF' in e ? 1 / num(e, 'invF') : (a - num(e, 'b')) / a);
}

function tmOf(input: Input) {
  return transverseMercator(
    ellipsoidOf(input),
    num(input, 'latitudeOrigin') * D2R,
    num(input, 'longitudeOrigin') * D2R,
    num(input, 'scale'),
    num(input, 'falseEasting'),
    num(input, 'falseNorthing'),
  );
}

/** The projection in metres, and the length of the case's unit in metres. */
function lccOf(input: Input) {
  const unit = num(input, 'unit');
  const p = lambertConic2(
    ellipsoidOf(input),
    num(input, 'latitudeOrigin') * D2R,
    num(input, 'longitudeOrigin') * D2R,
    num(input, 'parallel1') * D2R,
    num(input, 'parallel2') * D2R,
    num(input, 'falseEasting') * unit,
    num(input, 'falseNorthing') * unit,
  );
  return { p, unit };
}

function degrees([phi, lambda]: [number, number]): Outputs {
  return { latitude: phi / D2R, longitude: lambda / D2R };
}

function measuredRate(v: JsonValue): MeasuredRate {
  const r = asObject(v, 'A measurement');
  return { detected: flag(r, 'detected'), rate: num(r, 'rate'), spread: spreadOf(num(r, 'uncertainty')) };
}

function timeOf(v: JsonValue | undefined, what: string): number {
  const at = timeMs(v as CellValue);
  if (at === null) throw new Error(`${what} is not a date or a date-time.`);
  return at;
}

/** The readings of one site's run signals, weighed as the engines weigh them, in hours. */
function siteRunTime(input: Input): Outputs {
  const day = (key: string) => timeOf({ date: input[key] as string }, `The input ${key}`);
  const [from, to] = [day('from'), day('to') + 86_400_000];
  const stateOf = runStateOf(asObject(input['condition'], 'The input condition') as unknown as RunCondition);
  const all = new RunReadings(from, to);
  const readings = asList(input['readings'], 'readings').map((v) => asObject(v, 'A reading'));
  for (const r of readings) {
    const time = asObject(r['time'], "A reading's time");
    const equipment = r['equipment'] as string | null;
    const state = stateOf(r['value'] as CellValue);
    all.add(num(r, 'dataset'), 'A', equipment, timeOf(time, "A reading's time"), 'date' in time, state);
  }
  all.weigh();
  const site = all.sites.get('A');
  if (site === undefined) throw new Error('No reading counts.');
  const hours = (ms: number) => ms / 3_600_000;
  return {
    running: hours(site.running),
    stopped: hours(site.stopped),
    unknown: hours(to - from - site.running - site.stopped),
    held: readings.map((_, i) => {
      const use = all.use(i);
      return 'held' in use ? hours(use.held) : 0;
    }),
  };
}

/** One site through the reconciliation, as the engines reconcile each site. */
function reconcileSite(input: Input): Outputs {
  const site = input['site'];
  if (typeof site !== 'string') throw new Error('The input site is not a name.');
  const reconciler = new Reconciler(
    {
      from: '2026-01-01',
      to: '2026-01-01',
      inventoryUncertainty: 0,
      iterations: num(input, 'iterations'),
      seed: num(input, 'seed'),
    },
    num(input, 'periodHours'),
  );
  reconciler.add({
    name: site,
    inventory: asList(input['inventory'], 'inventory').map((v) => {
      const r = asObject(v, 'An inventory row');
      return { rate: num(r, 'rate'), spread: spreadOf(num(r, 'uncertainty')) };
    }),
    visits: asList(input['visits'], 'visits').map((visit) =>
      asList(visit, 'A visit').map((group) => asList(group, 'A group').map(measuredRate)),
    ),
    operatingHours: input['operatingHours'] === null ? null : num(input, 'operatingHours'),
    unknownHours: null,
    screening: 0,
    adjustment: null,
  });
  const [s] = reconciler.finish().sites;
  if (s === undefined) throw new Error('The reconciliation gave no site.');
  return {
    inventory: s.inventory?.value ?? null,
    inventoryLow: s.inventory?.low ?? null,
    inventoryHigh: s.inventory?.high ?? null,
    measured: s.measured?.value ?? null,
    gap: s.gap?.value ?? null,
    ratio: s.ratio?.value ?? null,
    operatingFraction: s.operatingFraction,
    nonDetectsAtZero: s.sensitivity?.nonDetectsAtZero ?? null,
    nonDetectsAtThreshold: s.sensitivity?.nonDetectsAtThreshold ?? null,
    operatingAllPeriod: s.sensitivity?.operatingAllPeriod ?? null,
  };
}

/** A case's rows, each the left's and the right's value, null where a side has none. */
function rowsOf(input: Input, key: string): [number | null, number | null][] {
  return asList(input[key], key).map((v) => {
    const row = asList(v, 'A row');
    if (row.length !== 2 || row.some((x) => x !== null && typeof x !== 'number'))
      throw new Error(`A row of ${key} is not two values.`);
    return row as [number | null, number | null];
  });
}

function basisOf(input: Input): 'total' | 'mean' {
  const basis = input['basis'];
  if (basis !== 'total' && basis !== 'mean') throw new Error('The input basis is not total or mean.');
  return basis;
}

/** Values compared as the comparison compares them: each row with both, and all of them together. */
function compareValues(input: Input): Outputs {
  const limit = (key: string) => (input[key] === null ? null : num(input, key));
  const limits = { amount: limit('amount'), percent: limit('percent') };
  const basis = basisOf(input);
  const tallyOf = (rows: [number | null, number | null][]) => {
    const tally = new TallyOf();
    for (const [l, r] of rows) tally.add(l, r, l !== null && r !== null && agrees(l, r, limits), false);
    return tally;
  };
  const rows = rowsOf(input, 'values');
  const both = rows.filter((row): row is [number, number] => !row.includes(null));
  const percentages = both.map(([l, r]) => percentOf(l - r, r));
  const all = tallyOf(rows);
  const { compared, left, right, difference, percent, onlyLeft, onlyRight } = all.result(basis);
  return {
    percentages: percentages.some((p) => p === null) ? null : (percentages as number[]),
    agree: both.map(([l, r]) => Number(agrees(l, r, limits))),
    compared,
    left,
    right,
    difference,
    percent,
    onlyLeft: onlyLeft.rows,
    onlyRight: onlyRight.rows,
    moved: 'moved' in input ? Number(tallyOf(rowsOf(input, 'moved')).clearlyBetterThan(all)) : null,
  };
}

/**
 * Rows split as the comparison splits them and added up. Each side of a row is the value and then its
 * factors, in the units named, by which the engine checks what they multiply to; or plain numbers.
 */
function splitDifference(input: Input): Outputs {
  const side = (key: string) =>
    asList(input[key], key).map((v) =>
      asList(v, 'A row').map((x) => {
        if (x !== null && typeof x !== 'number') throw new Error(`A row of ${key} has something else than numbers.`);
        return x;
      }),
    );
  const [lefts, rights] = [side('left'), side('right')];
  const by = (lefts[0] ?? []).slice(1).map((_, i) => i + 1);
  const pairs = (input['units'] === null ? [] : asList(input['units'], 'units')).map((unit, i) => {
    if (typeof unit !== 'string') throw new Error('A unit is not named.');
    const column = { id: `c${i}`, name: `x${i}`, type: 'number' as const, unit };
    return checkPair({ left: column.name, right: column.name, tolerance: { percent: 0 } }, false, () => column);
  });
  const split = pairs.length === 0 ? { of: 0, by, scale: 1 } : checkSplit({ of: 0, by }, pairs, false);
  const all = new SplitOf(by.length);
  lefts.forEach((left, i) => {
    const row = splitRow(split, left, rights[i] ?? []);
    if (row !== undefined) all.add(row);
  });
  const { rows, lacking, value, product, parts, rest } = all.result(basisOf(input));
  const every = (figures: (number | null)[]) => (figures.includes(null) ? null : (figures as number[]));
  return {
    rows,
    lacking,
    difference: value.difference,
    percent: value.percent,
    product: product.difference,
    parts: every(parts.map((p) => p.difference)),
    percentages: every(parts.map((p) => p.percent)),
    rest: rest.difference,
    restPercent: rest.percent,
  };
}

function times<T>(count: number, f: () => T): T[] {
  return Array.from({ length: count }, f);
}

/** Runs a case's function on its input, giving every output the function has. */
function run(fn: MethodFunction, input: Input): Outputs {
  switch (fn) {
    case 'geographic_to_geocentric': {
      const [x, y, z] = toGeocentric(ellipsoidOf(input), num(input, 'latitude') * D2R, num(input, 'longitude') * D2R);
      return { x, y, z };
    }
    case 'geocentric_to_geographic':
      return degrees(fromGeocentric(ellipsoidOf(input), num(input, 'x'), num(input, 'y'), num(input, 'z')));
    case 'helmert': {
      const h = {
        tx: num(input, 'tx'),
        ty: num(input, 'ty'),
        tz: num(input, 'tz'),
        rx: num(input, 'rx'),
        ry: num(input, 'ry'),
        rz: num(input, 'rz'),
        ds: num(input, 'ds'),
        positionVector: flag(input, 'positionVector'),
      };
      const [x, y, z] = helmert(h, flag(input, 'reverse'), num(input, 'x'), num(input, 'y'), num(input, 'z'));
      return { x, y, z };
    }
    case 'tm_forward': {
      const [easting, northing] = tmForward(tmOf(input), num(input, 'latitude') * D2R, num(input, 'longitude') * D2R);
      return { easting, northing };
    }
    case 'tm_reverse':
      return degrees(tmReverse(tmOf(input), num(input, 'easting'), num(input, 'northing')));
    case 'tm_round_trip': {
      const tm = tmOf(input);
      const [e, n] = tmForward(tm, num(input, 'latitude') * D2R, num(input, 'longitude') * D2R);
      return degrees(tmReverse(tm, e, n));
    }
    case 'lcc2_forward': {
      const { p, unit } = lccOf(input);
      const [e, n] = lccForward(p, num(input, 'latitude') * D2R, num(input, 'longitude') * D2R);
      return { easting: e / unit, northing: n / unit };
    }
    case 'lcc2_reverse': {
      const { p, unit } = lccOf(input);
      return degrees(lccReverse(p, num(input, 'easting') * unit, num(input, 'northing') * unit));
    }
    case 'xoshiro128ss': {
      const d = Draws.fromState(stateOf(input));
      return { outputs: times(num(input, 'count'), () => d.next()) };
    }
    case 'normal_draws': {
      const d = Draws.fromState(stateOf(input));
      return { draws: times(num(input, 'count'), () => d.normal()) };
    }
    case 'lognormal_spread': {
      const { sigma, half } = spreadOf(num(input, 'uncertainty'));
      return { sigma, half };
    }
    case 'lognormal_draws': {
      const d = Draws.fromState(stateOf(input));
      const spread = spreadOf(num(input, 'uncertainty'));
      return { draws: times(num(input, 'count'), () => d.lognormal(num(input, 'mean'), spread)) };
    }
    case 'percentile':
      return { value: percentile(Float64Array.from(numbers(input, 'values')).sort(), num(input, 'p')) };
    case 'site_run_time':
      return siteRunTime(input);
    case 'reconcile_site':
      return reconcileSite(input);
    case 'tangent_plane': {
      const o = planeAt(num(input, 'longitude0'), num(input, 'latitude0'));
      const nearest = nearestOf([{ kind: 'point', at: [num(input, 'longitude'), num(input, 'latitude')] }], o);
      if (nearest === null) throw new Error('The point has no position.');
      return { distance: Math.sqrt(nearest.d2), bearing: bearingOf(nearest.x, nearest.y) };
    }
    case 'health_score':
      return { score: healthScore(num(input, 'rows'), num(input, 'affected')) };
    case 'compare_values':
      return compareValues(input);
    case 'split_difference':
      return splitDifference(input);
  }
}

/** Each expected output, within the case's tolerance of what the function gave. */
function check(c: FunctionCase, got: Outputs): void {
  for (const [name, want] of Object.entries(c.expect)) {
    const tolerance = typeof c.tolerance === 'number' ? c.tolerance : c.tolerance[name];
    if (tolerance === undefined) throw new Error(`${c.title}: no tolerance for ${name}.`);
    const value = got[name];
    if (value === undefined || value === null) throw new Error(`${c.title}: the function gives no ${name}.`);
    const wants = Array.isArray(want) ? want : [want];
    const values = Array.isArray(value) ? value : [value];
    expect(values, `${c.title}: ${name}`).toHaveLength(wants.length);
    wants.forEach((w, i) => {
      const v = values[i] as number;
      expect(Math.abs(v - w), `${c.title}: ${name}[${i}] is ${v}, expected ${w} ± ${tolerance}`).toBeLessThanOrEqual(
        tolerance,
      );
    });
  }
}

describe('the register of calculation methods', () => {
  it('is read from its file, with the SHA-256 of the file as written', () => {
    expect(METHOD_REGISTER.version).toBe('2026.13');
    expect(METHOD_REGISTER.sha256).toBe(createHash('sha256').update(FILE_TEXT, 'utf8').digest('hex'));
    expect(Object.isFrozen(METHOD_REGISTER.methods[0])).toBe(true);
    const listed = listMethods();
    expect(listed).toEqual(METHOD_REGISTER);
    // Nothing reordered or left out on the way: the methods are the file's, member for member.
    const file = JSON.parse(FILE_TEXT) as { methods: unknown };
    expect(JSON.stringify(listed.methods)).toBe(JSON.stringify(file.methods));
    expect(Object.isFrozen(listed.methods[0])).toBe(false);
  });

  it('lists the methods of each category together, in the order of the categories', () => {
    const order = METHOD_REGISTER.methods.map((m) => METHOD_CATEGORIES.indexOf(m.category));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('fails a case whose expectation is wrong', () => {
    const wrong = {
      kind: 'function',
      title: 'wrong',
      source: 'A wrong expectation.',
      function: 'health_score',
      input: { rows: 7, affected: 2 },
      expect: { score: 71.5 },
      tolerance: 0.01,
    } as const satisfies FunctionCase;
    const got = run(wrong.function, wrong.input);
    expect(got).toEqual({ score: 71.4 });
    expect(() => check(wrong, got)).toThrow(/score\[0\] is 71\.4, expected 71\.5 ± 0\.01/);
  });

  it('runs every function at least once', () => {
    const named = new Set(
      METHOD_REGISTER.methods.flatMap((m) => m.cases.flatMap((c) => (c.kind === 'function' ? [c.function] : []))),
    );
    expect([...named].sort()).toEqual([...METHOD_FUNCTIONS].sort());
  });

  it('refuses a file that lists a method twice, or that its schema does not accept', () => {
    const file = JSON.parse(FILE_TEXT) as { methods: unknown[] };
    const twice = { ...file, methods: [...file.methods, file.methods[0]] };
    expect(() => loadMethodRegister(JSON.stringify(twice))).toThrow(/lists unit-conversion twice/);
    const blank = JSON.parse(FILE_TEXT) as { methods: { sources: string[] }[] };
    (blank.methods[0] as { sources: string[] }).sources = [];
    expect(() => loadMethodRegister(JSON.stringify(blank))).toThrow(/is not valid at methods\.0\.sources/);
  });
});

describe.each(METHOD_REGISTER.methods.map((m) => [m.id, m] as const))('method %s', (_id, method) => {
  const cases = method.cases.filter((c): c is FunctionCase => c.kind === 'function');
  if (cases.length === 0) {
    it('has only dataset cases, which the conformance suite runs', () => {
      expect(method.cases.every((c) => c.kind === 'dataset')).toBe(true);
    });
    return;
  }
  it.each(cases.map((c) => [c.title, c] as const))('%s', (_title, c) => {
    check(c, run(c.function, c.input));
  });
});
