/**
 * A difference split by its factors (SAD decision D-55): LNG cargoes as a ship and a terminal have
 * them, the requests an engine refuses with their messages, and generated comparisons, which the
 * conformance and the parity suites both run.
 */
import type {
  CompareRequest,
  CompareSide,
  DifferenceSplit,
  QuantityKind,
  Tolerance,
  UnitInfo,
  ValuePair,
} from '@tw/model';
import type { Draws } from './report-cases';

/**
 * Cargoes as the ship measured them. C-1 is the cargo of the U.S. National Bureau of Standards' manual
 * for custody transfer (NBSIR 85-3028, tables 3.2.11 and 3.4.6), whose density and calorific value the
 * ship and the shore have alike.
 */
export const SHIP_CARGOES = [
  'Cargo,Ship,Volume (m3),Density (kg/m3),GCV (MJ/kg),Energy (TJ)',
  'C-1,Columbia,113878.8,474.246,53.407,2884.324',
  'C-2,Columbia,165480.2,452.61,54.59,4073.86',
  'C-3,Meridian,138204.5,456.42,54.143,3402.06',
  'C-4,Meridian,140118.9,431.77,55.286,3333.51',
  'C-5,Columbia,141002.3,448.35,54.56,',
  'C-6,Meridian,150233.1,,,3702.5',
  'C-7,Columbia,120000,450,54,2916',
];

/** The same cargoes as the terminal has them, in units of its own: C-2 is 1 K warmer, and C-3 has the displaced gas left in. */
export const SHORE_CARGOES = [
  'Cargo number,Vessel,Received (m3),Density (g/cm3),GCV (MJ/kg),Energy received (GJ)',
  'C-1,Columbia,114000,0.474246,53.407,2887400',
  'C-2,Columbia,166026.4,0.451121,54.59,4072900',
  'C-3,Meridian,138190.2,0.45642,54.143,3414950',
  'C-4,Meridian,140094.7,,55.286,3333101',
  'C-5,Columbia,141010.9,0.44835,54.56,3449012',
  'C-6,Meridian,150240.8,0.4412,54.9,3638900',
  'C-8,Meridian,99000,0.45,54,2405700',
];

export const CARGO_VALUES: ValuePair[] = [
  { left: 'Volume', right: 'Received', tolerance: { percent: 0.2 } },
  { left: 'Density', right: 'Density', tolerance: { percent: 0.1 } },
  { left: 'GCV', right: 'GCV', tolerance: { percent: 0.1 } },
  { left: 'Energy', right: 'Energy received', tolerance: { percent: 0.1 } },
];

/** The energy by the volume, the density and the calorific value. */
export const CARGO_SPLIT: DifferenceSplit = { of: 3, by: [0, 1, 2] };

export function cargoRequest(left: CompareSide, right: CompareSide): CompareRequest {
  const key = [
    { left: 'Cargo', right: 'Cargo number' },
    { left: 'Ship', right: 'Vessel' },
  ];
  return { left, right, key, values: CARGO_VALUES, split: CARGO_SPLIT };
}

/** Two meters by their flow and their density, which differ by `more`, with one mass flow for all that. */
export const meterLines = (more: number): string[] => [
  'Tag,Flow (m3/h),Density (kg/m3),Mass flow (kg/h)',
  `FT-1,${100 + more},${800 + more},80000`,
  `FT-2,${300 - more},${900 + more},270000`,
];

/** The meters' mass flow by their flow and their density. */
export function meterRequest(left: CompareSide, right: CompareSide): CompareRequest {
  const values = ['Mass flow', 'Flow', 'Density'].map((n) => ({ left: n, right: n, tolerance: { amount: 0 } }));
  return { left, right, key: ['Tag'], values, split: { of: 0, by: [1, 2] } };
}

/** Columns whose units do not multiply, are missing, or are at two standard conditions. */
export const SPLIT_ODDITIES = [
  'Row,Rate (Sm3/d),Hours (h),Volume (Sm3),Volume at 0 °C (Nm3),GCV (MJ/Sm3),Energy (GJ),Plain,T (degC)',
  '1,24000,12,12000,11376,39,468,2,15',
  '2,24000,10,10000,9480,39,390,3,16',
];

/** What an engine refuses to split, of the cargoes and of SPLIT_ODDITIES, with what it says. */
export function refusedSplits(
  cargoes: CompareRequest,
  odd: CompareSide,
): { what: string; request: unknown; message: string; fix: string }[] {
  const FORM = {
    message:
      'The split does not name one of the values compared and the two to 4 others it is the product of, each by its place among them.',
    fix: 'Choose the value whose difference to split, and compare its factors too.',
  };
  const split = (s: unknown): unknown => ({ ...cargoes, split: s });
  const PRODUCT_FIX =
    'Choose the values that multiply to it, such as the volume, the density and the calorific value by mass for an energy.';
  /** Columns of SPLIT_ODDITIES against themselves, the first split by the others. */
  const own = (...names: string[]): CompareRequest => ({
    left: odd,
    right: odd,
    key: ['Row'],
    values: names.map((name) => ({ left: name, right: name, tolerance: { percent: 1 } })),
    split: { of: 0, by: names.slice(1).map((_, i) => i + 1) },
  });
  const { values: _values, ...plain } = cargoes;
  return [
    { what: 'a split that is null', request: split(null), ...FORM },
    { what: 'a split that is a name', request: split('Energy'), ...FORM },
    { what: 'a split without its factors', request: split({ of: 3 }), ...FORM },
    { what: 'a split without its value', request: split({ by: [0, 1, 2] }), ...FORM },
    { what: 'factors that are no list', request: split({ of: 3, by: 1 }), ...FORM },
    { what: 'one factor', request: split({ of: 3, by: [0] }), ...FORM },
    { what: 'a factor twice', request: split({ of: 3, by: [0, 1, 1] }), ...FORM },
    { what: 'the value as its own factor', request: split({ of: 3, by: [0, 1, 3] }), ...FORM },
    { what: 'a place beyond the values', request: split({ of: 3, by: [0, 1, 4] }), ...FORM },
    { what: 'a place below zero', request: split({ of: 3, by: [0, 1, -1] }), ...FORM },
    { what: 'half a place', request: split({ of: 3, by: [0, 1, 0.5] }), ...FORM },
    { what: 'a place that is text', request: split({ of: '3', by: [0, 1, 2] }), ...FORM },
    { what: 'a split without values', request: plain, ...FORM },
    {
      what: 'more than four factors',
      request: own('Energy', 'Volume', 'GCV', 'Hours', 'Rate', 'Plain'),
      ...FORM,
    },
    {
      what: 'totals',
      request: { ...own('Energy', 'Volume', 'Hours'), key: [], totals: true },
      message: 'A difference is split row by row, so totals cannot be split.',
      fix: 'Compare rows instead of totals, or leave the split out.',
    },
    {
      what: 'factors that give another quantity',
      request: split({ of: 3, by: [0, 1] }),
      message: 'Volume × Density does not give energy, so it does not split Energy.',
      fix: PRODUCT_FIX,
    },
    {
      what: 'a factor without a unit',
      request: own('Volume', 'Rate', 'Plain'),
      message: 'Plain has no unit, so nothing says what the factors multiply to.',
      fix: 'Set the unit of Plain first.',
    },
    {
      what: 'a temperature as a factor',
      request: own('Energy', 'Volume', 'T'),
      message: 'Volume × T does not give energy, so it does not split Energy.',
      fix: PRODUCT_FIX,
    },
    {
      what: 'factors at two standard conditions',
      request: own('Energy', 'Volume at 0 °C', 'GCV'),
      message:
        'Volume at 0 °C is at 0 °C and 101.325 kPa and GCV at 15 °C and 101.325 kPa: one calculation cannot mix standard conditions.',
      fix: 'Calculate with values at one set of conditions.',
    },
    {
      what: 'a value at other standard conditions than its factors',
      request: own('Volume at 0 °C', 'Rate', 'Hours'),
      message:
        'Volume at 0 °C is at 0 °C and 101.325 kPa and Rate at 15 °C and 101.325 kPa: one calculation cannot mix standard conditions.',
      fix: 'Calculate with values at one set of conditions.',
    },
  ];
}

/** What a drawn value is the product of, over quantities that occur together. */
type Product = readonly [of: QuantityKind, ...by: QuantityKind[]];
const DRAWN_PRODUCTS: readonly [Product, ...Product[]] = [
  ['energy', 'volume', 'density', 'calorific_mass'],
  ['energy', 'volume', 'density', 'calorific_mass'],
  ['energy', 'std_volume', 'calorific_std_volume'],
  ['energy', 'std_volume', 'std_density', 'calorific_mass'],
  ['energy', 'std_volume_rate', 'time', 'calorific_std_volume'],
  ['energy', 'volume_rate', 'time', 'density', 'calorific_mass'],
  ['energy_rate', 'std_volume_rate', 'calorific_std_volume'],
  ['mass', 'volume', 'density'],
  ['mass_rate', 'volume_rate', 'density'],
  ['std_volume', 'std_volume_rate', 'time'],
  ['volume_rate', 'area', 'velocity'],
  ['calorific_volume', 'density', 'calorific_mass'],
];

export interface DrawnSplit {
  /** The CSV files of the two sides. */
  left: string;
  right: string;
  request(left: CompareSide, right: CompareSide): CompareRequest;
}

/**
 * Two sides of a few rows whose values are nearly the product of their factors, in units drawn for each
 * side: rows on one side only, values left empty, zero, of either sign or too large to multiply, and now
 * and then units at other standard conditions, which a split refuses.
 */
export function drawnSplit(d: Draws, units: readonly UnitInfo[]): DrawnSplit {
  const quantities = d.pick(DRAWN_PRODUCTS);
  const conditions = ['std-15C-101.325kPa', 'std-0C-101.325kPa', 'std-20C-101.325kPa', 'std-60F-14.696psia'] as const;
  const at = d.pick(conditions);
  const columns = quantities.map((quantity, i) => {
    const mine = d.chance(0.04) ? d.pick(conditions) : at;
    const fit = units.filter((u) => u.quantity === quantity && (u.convention === null || u.convention === mine));
    const [left, right] = [
      d.pick(fit as [UnitInfo, ...UnitInfo[]]).code,
      d.pick(fit as [UnitInfo, ...UnitInfo[]]).code,
    ];
    return { name: i === 0 ? 'Whole' : `Factor ${i}`, left, right };
  });
  // The order the values are compared in, and the factors named in, is any.
  const shuffled = <T>(items: T[]): T[] => {
    const rest = [...items];
    return items.map(() => rest.splice(d.below(rest.length), 1)[0] as T);
  };
  const order = shuffled(columns.map((_, i) => i));
  const places = shuffled(quantities.slice(1).map((_, i) => order.indexOf(i + 1)));

  const rows = Array.from({ length: 1 + d.below(12) }, (_, n) => ({
    key: `r${n}`,
    group: d.pick(['a', 'b', '']),
    // Values of one size for both sides, a little apart or alike.
    factors: columns.slice(1).map(() => {
      const size = 10 ** (d.next() * 5 - 1) * (d.chance(0.05) ? -1 : 1);
      return [size, d.chance(0.3) ? size : size * (1 + (d.next() - 0.5) / 20)] as const;
    }),
    beyond: d.chance(0.5) ? 0 : (d.next() - 0.5) / 50,
  }));
  const cell = (v: number): string => {
    if (d.chance(0.04)) return '';
    return d.chance(0.02) ? d.pick(['0', '-0', '1e200', '-1e200', '1e308', '5e-324']) : String(v);
  };
  const side = (n: 0 | 1): string => {
    const header = ['Row', 'Group', ...columns.map((c) => `${c.name} (${n === 0 ? c.left : c.right})`)];
    const lines = rows.flatMap((r) => {
      if (d.chance(0.08)) return [];
      const factors = r.factors.map((f) => f[n]);
      const whole = factors.reduce((all, v) => all * v, 1) * (n === 0 ? 1 + r.beyond : 1);
      return [[r.key, r.group, ...[whole, ...factors].map(cell)].join(',')];
    });
    return [header.join(','), ...lines, 'last,a' + ',1'.repeat(columns.length), ''].join('\n');
  };
  const [left, right] = [side(0), side(1)];
  const key = d.pick<string[]>([['Row'], ['Row', 'Group'], []]);
  const tolerance = d.pick<Tolerance>([{ percent: 0 }, { percent: 0.5 }, { amount: 1 }, { amount: 0, percent: 2 }]);
  return {
    left,
    right,
    request: (l, r) => ({
      left: l,
      right: r,
      key,
      values: order.map((i) => {
        const { name } = columns[i] as (typeof columns)[number];
        return { left: name, right: name, tolerance };
      }),
      split: { of: order.indexOf(0), by: places },
    }),
  };
}
