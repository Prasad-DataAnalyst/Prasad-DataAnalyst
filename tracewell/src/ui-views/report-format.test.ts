import { describe, expect, it } from 'vitest';
import type { ProductionReport, ReportFigures, ReportedValue } from '@tw/model';
import { t } from '@tw/ui-shell';
import {
  basisText,
  changeFigure,
  dayFigures,
  dayHeads,
  meanDecimals,
  noteDays,
  reportFigure,
  reportTitle,
  seriesCell,
  seriesFigures,
  seriesHeads,
  totalsHeads,
  totalsRows,
} from './report-format';

const value = (name: string, unit: string | null, more: Partial<ReportedValue> = {}): ReportedValue => ({
  column: name,
  name,
  unit,
  as: 'total',
  adds: true,
  amountUnit: null,
  decimals: 0,
  amountDecimals: null,
  ...more,
});
const OIL = value('Oil', 'bbl');
const FLOW = value('Flow', 'MMscf/d', { amountUnit: 'MMscf', decimals: 4, amountDecimals: 3 });
const THP = value('THP', 'barg', { as: 'mean', adds: false, decimals: 1 });
const STOCK = value('Stock', 'bbl', { as: 'last' });
const LEVEL = value('Level', 'm', { as: 'last', adds: false, decimals: 2 });

const figures = (more: Partial<ReportFigures>): ReportFigures => ({
  day: null,
  before: null,
  change: null,
  amount: null,
  total: null,
  mean: null,
  ...more,
});
const OF = {
  oil: figures({ day: 4570, before: 4044, change: 526, total: 22643, mean: 4528.6 }),
  flow: figures({
    day: 108.32468,
    before: 109.5,
    change: -1.17532,
    amount: { day: 87.78031, before: 109.5, change: -21.71969 },
    total: 197.28031,
    mean: 108.91234,
  }),
  thp: figures({ day: 44.25, before: 49.18333, change: -4.93333, mean: 45.479166 }),
  stock: figures({ day: 1200, before: 1100, change: 100 }),
  level: figures({ day: 3.5, before: 3.25, change: 0.25 }),
};

const report = (period: 'day' | 'month', series = true): ProductionReport =>
  ({
    name: 'Alpha Field',
    settings: { period, of: period === 'day' ? '2026-12-05' : '2026-12' },
    seriesColumns: series ? [{ column: 'Well', name: 'Well', type: 'string', unit: null }] : [],
    values: [OIL, FLOW, THP, STOCK, LEVEL],
    seriesCount: series ? 6 : 1,
    all: [OF.oil, OF.flow, OF.thp, OF.stock, OF.level].map((f) => ({ ...f, reporting: 5 })),
  }) as unknown as ProductionReport;

describe('the numbers of a report', () => {
  it('have the decimals the engine gives, a mean one more, and a change its sign', () => {
    expect(reportFigure(22643, 0)).toBe('22,643');
    expect(reportFigure(24, 1)).toBe('24.0');
    expect(reportFigure(null, 1)).toBe('—');
    expect(reportFigure(null, null)).toBe('—');
    expect([meanDecimals(0), meanDecimals(2), meanDecimals(null)]).toEqual([1, 3, null]);
    expect(changeFigure(526, 4044, 0)).toBe('+526');
    expect(changeFigure(-4.93333, 49.18333, 2)).toBe('-4.93');
    expect(changeFigure(0, 24, 1)).toBe('0.0');
    expect(changeFigure(null, 24, 1)).toBe('—');
  });

  it('are written with a power of ten when no number of decimals suits them', () => {
    expect(reportFigure(3e-12, null)).toBe('3E-12');
    expect(reportFigure(1234567.891, null)).toBe('1.23457E6');
    expect(reportFigure(0, null)).toBe('0');
    expect(changeFigure(3e-12, 1e-12, null)).toBe('+3E-12');
    expect(changeFigure(0, 1e-12, null)).toBe('0');
  });
});

describe('what a value comes to over all the series', () => {
  it('is on the day, the day before and the month to date, a rate and its amounts apart', () => {
    const r = report('day');
    expect(reportTitle(r, t)).toBe('Alpha Field: daily report, 2026-12-05');
    expect(totalsHeads('day', t)).toEqual(['Day', 'Day before', 'Change', 'Month to date']);
    expect(totalsRows(r, t).map((x) => [x.name, x.unit, ...x.figures, x.reporting])).toEqual([
      ['Oil', 'bbl', '4,570', '4,044', '+526', '22,643', 5],
      // A rate's month to date is a mean of its days; its amounts add up.
      ['Flow', 'MMscf/d', '108.3247', '109.5000', '-1.1753', '108.91234', 5],
      ['Flow', 'MMscf', '87.780', '109.500', '-21.720', '197.280', 5],
      // A mean over the series has one decimal more than their values.
      ['THP', 'barg', '44.25', '49.18', '-4.93', '45.48', 5],
      ['Stock', 'bbl', '1,200', '1,100', '+100', '—', 5],
      ['Level', 'm', '3.500', '3.250', '+0.250', '—', 5],
    ]);
  });

  it('is over the month, with the mean of its days and its last day', () => {
    const r = report('month');
    expect(reportTitle(r, t)).toBe('Alpha Field: monthly report, 2026-12');
    expect(totalsHeads('month', t)).toEqual(['Total', 'Mean per day', 'Last day']);
    expect(totalsRows(r, t).map((x) => [x.name, x.unit, ...x.figures])).toEqual([
      ['Oil', 'bbl', '22,643', '4,528.6', '4,570'],
      ['Flow', 'MMscf/d', '—', '108.91234', '108.3247'],
      ['Flow', 'MMscf', '197.280', '—', '87.780'],
      ['THP', 'barg', '—', '45.48', '44.25'],
      ['Stock', 'bbl', '—', '—', '1,200'],
      ['Level', 'm', '—', '—', '3.500'],
    ]);
  });

  it('says how each adds up, as the workbook does', () => {
    const said = (series: boolean) => totalsRows(report('day', series), t).map((x) => x.basis);
    expect(said(true)).toEqual([
      'Added up over the series and the days.',
      'Added up over the series; the mean over the days.',
      "The rate over each day's hours, added up over the series and the days.",
      'The mean over the series and the days.',
      "Added up over the series; over the days, the last day's.",
      "The mean over the series; over the days, the last day's.",
    ]);
    expect(said(false)).toEqual([
      'Added up over the days.',
      'The mean over the days.',
      "The rate over each day's hours, added up over the days.",
      'The mean over the days.',
      "The last day's value.",
      "The last day's value.",
    ]);
    expect(basisText(value('Oil', 'bbl', { as: 'mean', adds: false }), true, false, t)).toBe(
      'The mean over the series and the days.',
    );
  });
});

describe('what a value comes to by a series and by a day', () => {
  it('has a column for each figure its basis gives, a rate its total in the unit of its amounts', () => {
    expect([OIL, FLOW, THP, STOCK].map((v) => seriesHeads(v, 'day', t))).toEqual([
      ['Day', 'Change', 'Month to date'],
      ['Day', 'Change', 'Month to date [MMscf]'],
      ['Day', 'Change', 'Month to date'],
      ['Day', 'Change'],
    ]);
    expect([OIL, FLOW, THP, STOCK].map((v) => seriesHeads(v, 'month', t))).toEqual([
      ['Total', 'Mean per day'],
      ['Total [MMscf]', 'Mean per day'],
      ['Mean per day'],
      ['Last day'],
    ]);
  });

  it('fills those columns, a series having its own value on the day and not a mean of several', () => {
    expect(seriesFigures(OIL, OF.oil, 'day')).toEqual(['4,570', '+526', '22,643']);
    expect(seriesFigures(FLOW, OF.flow, 'day')).toEqual(['108.3247', '-1.1753', '197.280']);
    expect(seriesFigures(THP, OF.thp, 'day')).toEqual(['44.3', '-4.9', '45.48']);
    expect(seriesFigures(STOCK, OF.stock, 'day')).toEqual(['1,200', '+100']);
    expect(seriesFigures(OIL, OF.oil, 'month')).toEqual(['22,643', '4,528.6']);
    expect(seriesFigures(FLOW, OF.flow, 'month')).toEqual(['197.280', '108.91234']);
    expect(seriesFigures(THP, OF.thp, 'month')).toEqual(['45.48']);
    expect(seriesFigures(STOCK, OF.stock, 'month')).toEqual(['1,200']);
    for (const period of ['day', 'month'] as const) {
      for (const [v, f] of [[OIL, OF.oil] as const, [FLOW, OF.flow] as const, [LEVEL, OF.level] as const]) {
        expect(seriesFigures(v, f, period)).toHaveLength(seriesHeads(v, period, t).length);
      }
    }
  });

  it('gives each day a value over the series, and a rate its amount beside it', () => {
    expect(dayHeads(OIL, t)).toEqual(['Oil [bbl]']);
    expect(dayHeads(FLOW, t)).toEqual(['Flow [MMscf/d]', 'Flow, amount [MMscf]']);
    expect(dayHeads(value('Choke', null), t)).toEqual(['Choke']);
    expect(dayFigures(OIL, { value: 4786, amount: null })).toEqual(['4,786']);
    expect(dayFigures(FLOW, { value: 109.5, amount: 87.78031 })).toEqual(['109.5000', '87.780']);
    expect(dayFigures(THP, { value: 44.3, amount: null })).toEqual(['44.30']);
    expect(dayFigures(THP, { value: null, amount: null })).toEqual(['—']);
  });
});

describe('the words of a report', () => {
  it('name a series by its value, and one without by none', () => {
    expect(seriesCell('A-03', t)).toBe('A-03');
    expect(seriesCell(12, t)).toBe('12');
    expect(seriesCell({ date: '2026-12-05' }, t)).toBe('2026-12-05');
    expect(seriesCell(null, t)).toBe('none');
  });

  it('name the day or the days of a note', () => {
    expect(noteDays({ from: '2026-12-03', to: '2026-12-03', days: 1 }, t)).toBe('2026-12-03');
    expect(noteDays({ from: '2026-12-06', to: '2026-12-31', days: 26 }, t)).toBe('2026-12-06 to 2026-12-31 (26 days)');
  });
});
