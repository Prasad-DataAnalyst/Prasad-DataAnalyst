/**
 * Cases of the daily and monthly reports (SAD decision D-52) that every engine is held to: a small
 * dataset worked by hand, the requests a report refuses, and generated datasets for the parity suite.
 */
import type { ReportBasis } from '@tw/model';

/** Two tanks and a line over the turn of a month. */
export const TANKS: readonly string[] = [
  'date,tank,stock (bbl),counter,temp (degC),flow (m3/h),note',
  '2026-02-28,T1,100,10,20,1,',
  '2026-02-28,T2,200,20,30,2,',
  '2026-03-01,T1,110,11,21,1.5,',
  '2026-03-01,T2,190,22,31,2.5,',
  '2026-03-03,T1,130,13,,1.25,',
  '2026-03-03,T2,,,,,',
  ',T1,999,99,99,9,no date',
];

/**
 * Settings no engine takes for the tanks, given the IDs of their columns: what is wrong, the
 * settings, and the message.
 */
export function refusedOfTanks(id: (name: string) => string): [string, unknown, string][] {
  const good = {
    period: 'day',
    of: null,
    date: id('date'),
    series: [id('tank')],
    values: [{ column: id('stock'), as: 'last' }],
  };
  const values = "The report's values are not a list of a number column and how it adds up each.";
  return [
    ['no settings', undefined, "The report's period is not a day or a month."],
    ['a period of a week', { ...good, period: 'week' }, "The report's period is not a day or a month."],
    ['a day that is no date', { ...good, of: '2026-02-30' }, 'The day "2026-02-30" is not a date written YYYY-MM-DD.'],
    ['a day that is no text', { ...good, of: 5 }, 'The day 5 is not a date written YYYY-MM-DD.'],
    [
      'a month with a day',
      { ...good, period: 'month', of: '2026-02-01' },
      'The month "2026-02-01" is not a month written YYYY-MM.',
    ],
    ['no series list', { ...good, series: 'tank' }, 'The series columns are not a list of column IDs.'],
    ['a value without a basis', { ...good, values: [{ column: id('stock') }] }, values],
    ['values that are no list', { ...good, values: {} }, values],
    ['no value', { ...good, values: [] }, 'Choose at least one value to report.'],
    [
      'too many values',
      { ...good, values: Array.from({ length: 31 }, () => good.values[0]) },
      'A report gives at most 30 values of each series, and this one asks for 31.',
    ],
    [
      'a date column that is text',
      { ...good, date: id('note') },
      'note is not a date or date-time column, so it cannot say which day a row is of.',
    ],
    [
      'the date as a series column',
      { ...good, series: [id('date')] },
      'date is the date column, so it cannot also name the series.',
    ],
    ['a series column twice', { ...good, series: [id('tank'), id('tank')] }, 'tank is named twice as a series column.'],
    [
      'a value that is text',
      { ...good, values: [{ column: id('note'), as: 'mean' }] },
      'note is not a number column, so it cannot be reported.',
    ],
    [
      'a value that names the series',
      { ...good, values: [{ column: id('tank'), as: 'last' }] },
      'tank names the series, so it cannot also be a value of the report.',
    ],
    ['a value twice', { ...good, values: [good.values[0], good.values[0]] }, 'stock is reported twice.'],
    [
      'a total of temperatures',
      { ...good, values: [{ column: id('temp'), as: 'total' }] },
      'temp is in degC, and values in degC do not add up to a total.',
    ],
    ['a day without a row', { ...good, of: '2026-03-02' }, 'There is no row on 2026-03-02.'],
    ['a month without a row', { ...good, period: 'month', of: '2026-04' }, 'There is no row in 2026-04.'],
    [
      'rows of several series taken as one',
      { ...good, series: [] },
      'There is more than one row on 2026-03-01, and a report needs one row for each day.',
    ],
  ];
}

/** A stream of numbers that is the same for the same seed (mulberry32), and draws from it. */
export function draws(seed: number) {
  let s = seed | 0;
  /** From 0 up to, but not including, 1. */
  const next = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  /** A whole number below `n`. */
  const below = (n: number): number => Math.floor(next() * n);
  return {
    next,
    below,
    chance: (p: number): boolean => next() < p,
    pick: <const T>(of: readonly [T, ...T[]]): T => of[below(of.length)] as T,
  };
}

export type Draws = ReturnType<typeof draws>;

/** The columns of a generated dataset that name its series, and how each of its values may add up. */
export const DRAWN_SERIES = ['well', 'no', 'on', 'since'] as const;

export function basisDrawn(d: Draws, unit: string | null): ReportBasis {
  return unit === 'barg' ? d.pick(['mean', 'last']) : d.pick(['total', 'total', 'mean', 'last']);
}

export interface DrawnDays {
  /** The CSV file. */
  text: string;
  /** The first day, and how many there are from it, as milliseconds since 1970 and a count. */
  start: number;
  days: number;
  /** Whether each row has a date, an instant in UTC, or a clock time that names no zone. */
  dated: 'date' | 'instant' | 'clock';
}

/**
 * Up to seven weeks of up to five series that text, whole numbers, a true or false and a date name
 * together: rows left out, repeated, undated and out of order, blanks, and values of every size.
 */
export function drawnDays(d: Draws): DrawnDays {
  const start = Date.UTC(2025, d.below(14), 1 + d.below(28));
  const days = 1 + d.below(50);
  const dated = d.pick(['date', 'date', 'instant', 'clock']);
  const series = Array.from({ length: 1 + d.below(5) }, (_, i) => [
    d.pick(['A-1', 'B 2', '"c,3"', 'é', '', `W${i}`]),
    d.pick(['0', '-0', '7', '12', '', `${i}`]),
    d.pick(['true', 'false', '']),
    d.pick(['2020-01-01', '2021-06-30', '']),
  ]);
  const value = (): string => {
    if (d.chance(0.12)) return '';
    const kind = d.next();
    if (kind < 0.3) return String(d.below(1000));
    if (kind < 0.6) return String(d.below(10_000) / 10 ** d.below(5));
    if (kind < 0.8) return String(d.next() * 100);
    if (kind < 0.85) return String(-d.next() * 50);
    if (kind < 0.88) return '-0';
    if (kind < 0.9) return String(d.next() * 1e-7);
    if (kind < 0.92) return String(d.next() * 1e16);
    return '0';
  };
  const rows: string[] = [];
  for (let n = 0; n < days; n++) {
    for (const names of series) {
      if (d.chance(0.15)) continue;
      const midnight = new Date(start + n * 86_400_000).toISOString();
      const at = { date: midnight.slice(0, 10), instant: midnight, clock: midnight.slice(0, 19) }[dated];
      for (let copies = d.chance(0.02) ? 2 : 1; copies > 0; copies--) {
        rows.push([d.chance(0.02) ? '' : at, ...names, ...Array.from({ length: 5 }, value)].join(','));
      }
    }
  }
  if (d.chance(0.5)) {
    for (let i = rows.length - 1; i > 0; i--) {
      const j = d.below(i + 1);
      [rows[i], rows[j]] = [rows[j] as string, rows[i] as string];
    }
  }
  const header = 'when,well,no,on,since,oil (bbl),rate (Mscf/d),press (barg),plain,flow (m3/h)';
  return { text: `${[header, ...rows].join('\n')}\n`, start, days, dated };
}
