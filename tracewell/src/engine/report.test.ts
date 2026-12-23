/**
 * Daily and monthly reports (SAD decision D-52): the figures of a large made-up dataset against a
 * plain calculation of them, the decimals numbers are shown with, long lists on the screen and in
 * the workbook, and a workbook whose cells do not add up to its totals. The figures of the fixtures
 * and every refusal are in tests/conformance/report.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { writeReportWorkbook, readBack, reportFacts, reportWorkbookSheets, DEFAULT_WRITERS } from '@tw/export';
import { openWorkbook } from '@tw/formats-xlsx';
import { readZip } from '@tw/io';
import type { DatasetSummary, ExportResult, ProductionReport, ReportBasis, ReportSettings } from '@tw/model';
import type { LocalEngine } from './engine';
import { decimalsFor, workOutReport } from './report';
import type { ProjectState } from './state';
import { awaitJob, columnId, newEngine, withProject } from './__fixtures__/session';

async function fromText(engine: LocalEngine, name: string, lines: string[]): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(`${lines.join('\n')}\n`);
  return awaitJob<DatasetSummary>(engine, await engine.importFile({ kind: 'bytes', bytes, name }));
}

const report = async (engine: LocalEngine, datasetId: string, settings: ReportSettings) =>
  awaitJob<ProductionReport>(engine, await engine.productionReport({ datasetId, settings }));

/** A fixed stream of numbers from 0 to 1. */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('the decimals numbers are shown with', () => {
  it('are the fewest that show every number as it is', () => {
    expect(decimalsFor([])).toBe(0);
    expect(decimalsFor([0, 0])).toBe(0);
    expect(decimalsFor([1231, 848, -12])).toBe(0);
    expect(decimalsFor([24, 14.3])).toBe(1);
    expect(decimalsFor([0.1 + 0.2, 1.1 * 3])).toBe(1);
    expect(decimalsFor([42.25, 7])).toBe(2);
    expect(decimalsFor([-0.125])).toBe(3);
    expect(decimalsFor([1e15, 3])).toBe(0);
    // What adding leaves over, far below the numbers themselves, asks for no more.
    expect(decimalsFor([0.5, 0.1 + 0.2 - 0.3])).toBe(1);
  });

  it('give six significant digits of the largest number that needs more than three', () => {
    expect(decimalsFor([1 / 3])).toBe(6);
    expect(decimalsFor([61.58926079734219, 0.5])).toBe(4);
    expect(decimalsFor([1234567.891234])).toBe(0);
    expect(decimalsFor([0.0001234])).toBe(9);
    expect(decimalsFor([1.5e-5])).toBe(10);
  });

  it('are none in particular for numbers no fixed number of them suits', () => {
    expect(decimalsFor([1.5e-6])).toBeNull();
    expect(decimalsFor([2e-6])).toBeNull();
    expect(decimalsFor([3e-12, 0])).toBeNull();
    expect(decimalsFor([1 / 3, 1e17])).toBeNull();
  });
});

describe('the figures of many series', () => {
  const days = Array.from({ length: 75 }, (_, i) => new Date(Date.UTC(2026, 0, 10 + i)).toISOString().slice(0, 10));
  const next = random(52);
  /** Each row: the day, the well, and its hours, flow, pressure and stock, any of them missing. */
  const rows: { day: string; well: string; values: (number | null)[] }[] = [];
  for (const day of days) {
    for (let w = 0; w < 40; w++) {
      // A well may stop, or have a row missing.
      if ((w % 9 === 4 && day > '2026-02-10') || next() < 0.04) continue;
      const value = (of: number) => (next() < 0.05 ? null : Math.round(next() * of * 1000) / 1000);
      rows.push({ day, well: `W-${w}`, values: [value(24), value(5), value(60), value(900)] });
    }
  }
  const text = ['day,well,on (h),flow (MMscf/d),pressure (barg),stock (bbl)'];
  for (const r of rows) text.push([r.day, r.well, ...r.values.map((v) => v ?? '')].join(','));

  const bases: ReportBasis[] = ['total', 'total', 'mean', 'last'];
  const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
  const some = (x: (number | null)[]) => x.filter((v): v is number => v !== null);
  const near = (got: number | null | undefined, want: number | null, what: string) => {
    if (want === null) expect(got, what).toBeNull();
    else expect(Math.abs((got ?? NaN) - want), what).toBeLessThanOrEqual(1e-9 * Math.max(1, Math.abs(want)));
  };

  it('are those of a plain calculation, on every day and in every month', async () => {
    const engine = await withProject(newEngine());
    const ds = await fromText(engine, 'wells.csv', text);
    const id = (name: string) => columnId(engine, ds.id, name);
    const names = ['on', 'flow', 'pressure', 'stock'];
    const values = await Promise.all(names.map(async (n, i) => ({ column: await id(n), as: bases[i] as ReportBasis })));
    const base = { date: await id('day'), series: [await id('well')], values };
    const periods = [
      ...['2026-01-10', '2026-01-31', '2026-02-01', '2026-02-02', '2026-03-01', '2026-03-25'],
      ...['2026-01', '2026-02', '2026-03'],
    ];
    for (const of of periods) {
      const daily = of.length === 10;
      const r = await report(engine, ds.id, { ...base, period: daily ? 'day' : 'month', of });
      const month = of.slice(0, 7);
      const inside = rows.filter((x) => x.day.startsWith(month) && (!daily || x.day <= of));
      const last = daily ? of : (r.days[r.days.length - 1]?.date as string);
      const before = daily ? (days[days.indexOf(of) - 1] ?? null) : null;
      const wells = [...new Set(rows.filter((x) => x.day <= last).map((x) => x.well))];
      expect(
        r.lines.map((l) => l.series[0]),
        of,
      ).toEqual(wells);
      expect(r.seriesCount).toBe(wells.length);
      expect(r.rows).toBe(inside.length + rows.filter((x) => x.day === before && !x.day.startsWith(month)).length);
      const at = (day: string | null, well: string, v: number) =>
        rows.find((x) => x.day === day && x.well === well)?.values[v] ?? null;

      names.forEach((name, v) => {
        const as = bases[v];
        const what = (figure: string) => `${name}, ${figure}, ${of}`;
        /** Over the wells on a day: the sum, or for the pressure the mean. */
        const over = (day: string | null) => {
          const x = some(wells.map((w) => at(day, w, v)));
          return x.length === 0 ? null : sum(x) / (as === 'mean' ? x.length : 1);
        };
        const all = r.all[v];
        near(all?.day, over(last), what('day'));
        near(all?.before, over(before), what('before'));
        const [on, was] = [over(last), over(before)];
        near(all?.change, on === null || was === null ? null : on - was, what('change'));
        const seen = some(inside.map((x) => x.values[v] ?? null));
        const reporting = new Set(inside.filter((x) => x.values[v] != null).map((x) => x.well));
        const withValue = new Set(inside.filter((x) => x.values[v] != null).map((x) => x.day)).size;
        near(all?.total, as === 'total' ? sum(seen) : null, what('total'));
        const mean = as === 'total' ? sum(seen) / withValue : sum(seen) / seen.length;
        near(all?.mean, as === 'last' || seen.length === 0 ? null : mean, what('mean'));
        expect(all?.reporting, what('reporting')).toBe(
          daily ? some(wells.map((w) => at(of, w, v))).length : reporting.size,
        );
        // MMscf/d over a day of 24 hours is as many MMscf.
        if (name === 'flow') near(all?.amount?.day, on, what('amount'));
        else expect(all?.amount).toBeNull();
        r.lines.forEach((l, w) => {
          const own = some(inside.filter((x) => x.well === wells[w]).map((x) => x.values[v] ?? null));
          near(l.values[v]?.day, at(last, wells[w] as string, v), what(`day of ${wells[w]}`));
          near(l.values[v]?.total, as === 'total' && own.length > 0 ? sum(own) : null, what(`total of ${wells[w]}`));
          near(l.values[v]?.mean, as === 'last' || own.length === 0 ? null : sum(own) / own.length, what('mean'));
        });
        r.days.forEach((d) => near(d.values[v]?.value, over(d.date), what(d.date)));
      });

      r.lines.forEach((l, w) => {
        const own = inside.filter((x) => x.well === wells[w] && some(x.values).length > 0);
        expect(l.daysMissing).toBe(r.days.length - own.length);
        expect(l.valuesMissing).toBe(sum(own.map((x) => x.values.filter((y) => y === null).length)));
      });
      for (const d of r.days) {
        const own = rows.filter((x) => x.day === d.date && some(x.values).length > 0);
        expect([d.reporting, d.notReporting]).toEqual([own.length, wells.length - own.length]);
      }
      const result = await awaitJob<ExportResult>(
        engine,
        await engine.exportData({ datasetId: ds.id, profile: 'production-report', report: r.settings }),
      );
      expect(
        result.validation.checks.filter((c) => !c.ok),
        of,
      ).toEqual([]);
    }
  });

  it('are listed up to a number on the screen, and all of them in the workbook', async () => {
    const engine = await withProject(newEngine());
    const lines = ['day,well,oil (bbl),gas (Mscf)'];
    for (let w = 0; w < 700; w++) lines.push(`2026-03-01,W-${w},${w % 7 === 0 ? '' : w},${w}`);
    const ds = await fromText(engine, 'many.csv', lines);
    const id = (name: string) => columnId(engine, ds.id, name);
    const settings: ReportSettings = {
      period: 'day',
      of: null,
      date: await id('day'),
      series: [await id('well')],
      values: [
        { column: await id('oil'), as: 'total' },
        { column: await id('gas'), as: 'total' },
      ],
    };
    const r = await report(engine, ds.id, settings);
    expect([r.lines.length, r.seriesCount, r.notes.length, r.noteCount]).toEqual([500, 700, 101, 101]);
    expect(r.notes[0]).toMatchObject({ kind: 'no-rows', from: '2026-02-28', to: '2026-02-28' });
    expect(r.all[1]).toMatchObject({ day: (699 * 700) / 2, reporting: 700 });
    const { bytes } = await awaitJob<ExportResult>(
      engine,
      await engine.exportData({ datasetId: ds.id, profile: 'production-report', report: settings }),
    );
    const book = openWorkbook(readZip(bytes as Uint8Array).read('daily-report-2026-03-01.xlsx'));
    expect(book.readSheet('Day').rows).toHaveLength(701);
    expect(book.readSheet('Notes').rows).toHaveLength(102);

    // Every row its own series: more than a report has.
    const wide = ['day,well,oil (bbl)'];
    for (let w = 0; w <= 10_000; w++) wide.push(`2026-03-01,X-${w},1`);
    const more = await fromText(engine, 'wide.csv', wide);
    const asked = {
      ...settings,
      date: await columnId(engine, more.id, 'day'),
      series: [await columnId(engine, more.id, 'well')],
      values: [{ column: await columnId(engine, more.id, 'oil'), as: 'total' as const }],
    };
    await expect(report(engine, more.id, asked)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: 'The rows are of more than 10000 series, the most a report has.',
    });
  });
});

describe('the workbook of a report', () => {
  const lines = [
    'day,well,area,oil (bbl),gas rate (MMscf/d),stock (bbl)',
    '2026-03-01,W-1,North,100.5,2,900',
    '2026-03-01,W-2,South,200,4,',
    '2026-03-02,W-1,North,110,2.5,950',
    '2026-03-02,W-2,South,190,3.5,400',
  ];

  /** The report's data as the export has it, from the project the engine holds. */
  async function dataOf(settings: Partial<ReportSettings> = {}) {
    const engine = await withProject(newEngine());
    const ds = await fromText(engine, 'w.csv', lines);
    const id = (name: string) => columnId(engine, ds.id, name);
    const { state } = engine as unknown as { state: ProjectState };
    return workOutReport(state, {
      datasetId: ds.id,
      settings: {
        period: 'day',
        of: null,
        date: await id('day'),
        series: [await id('well'), await id('area')],
        values: [
          { column: await id('oil'), as: 'total' },
          { column: await id('gas rate'), as: 'total' },
          { column: await id('stock'), as: 'last' },
        ],
        ...settings,
      },
    });
  }

  const book = { created: '2026-12-23T09:30:00.000Z' as const, creator: 'Tess', title: 'w: daily report, 2026-03-02' };
  type Built = ReturnType<typeof reportWorkbookSheets>;
  const failing = ({ sheets, additions }: Built, written: Built['sheets'] = sheets) =>
    readBack
      .workbook(writeReportWorkbook(written, book, DEFAULT_WRITERS), 'r.xlsx', sheets, additions)
      .filter((c) => !c.ok)
      .map((c) => [c.id, c.detail]);
  /** The sheets with one cell of one of them changed. */
  const changed = (built: Built, name: string, row: number, column: number, by: number): Built['sheets'] =>
    built.sheets.map((s) =>
      s.name !== name
        ? s
        : {
            ...s,
            rows: s.rows.map((r, i) => (i === row - 1 ? r.map((v, c) => (c === column ? (v as number) + by : v)) : r)),
          },
    );

  it('has cells that add up to its totals, by the day, by the series and by both', async () => {
    const daily = reportWorkbookSheets(await dataOf(), [], []);
    expect(failing(daily)).toEqual([]);
    expect(daily.additions.map((a) => [a.sheet, a.column, a.total.sheet, a.total.row, a.total.column])).toEqual([
      // Oil on the day, and to date by the wells and by the days.
      ['Day', 3, 'Summary', 1, 4],
      ['Day', 5, 'Summary', 1, 7],
      ['Month to date', 1, 'Summary', 1, 7],
      // The gas rate on the day, and its amount to date.
      ['Day', 6, 'Summary', 2, 4],
      ['Day', 8, 'Summary', 3, 7],
      ['Month to date', 3, 'Summary', 3, 7],
      // The stock on the day only: over the days, the last day's stands.
      ['Day', 9, 'Summary', 4, 4],
    ]);
    const monthly = reportWorkbookSheets(await dataOf({ period: 'month', of: '2026-03' }), [], []);
    expect(failing(monthly)).toEqual([]);
    expect(monthly.additions).toHaveLength(2 * (2 + 2));
    expect(monthly.additions[3]).toEqual({
      sheet: 'Daily values',
      column: 3,
      from: 32,
      to: 62,
      total: { sheet: 'Month', row: 2, column: 4 },
    });
  });

  it('fails its read-back when a total is not what its cells add up to', async () => {
    const built = reportWorkbookSheets(await dataOf(), [], []);
    // A total worked out wrong is written and read back as it is; only adding up the cells again finds it.
    const wrong = { ...built, sheets: changed(built, 'Summary', 1, 7, 0.5) };
    expect(failing(wrong)).toEqual([
      ['RB-REPORT-TOTALS', "Totals that the file's own cells do not add up to: Summary!H2, Summary!H2."],
    ]);
    const month = reportWorkbookSheets(await dataOf({ period: 'month', of: '2026-03' }), [], []);
    expect(failing({ ...month, sheets: changed(month, 'Daily values', 1, 3, 1) })).toEqual([
      ['RB-REPORT-TOTALS', "Totals that the file's own cells do not add up to: Month!E2."],
    ]);
    // A cell that changed on its way to the file is found by both.
    expect(failing(built, changed(built, 'Day', 2, 3, 1e-3))).toEqual([
      ['RB-XLSX-VALUES', 'Cells that do not read back as written: Day!D3.'],
      ['RB-REPORT-TOTALS', "Totals that the file's own cells do not add up to: Summary!E2."],
    ]);
  });

  it('fails its read-back when a sheet is not laid out as it was given', async () => {
    const built = reportWorkbookSheets(await dataOf(), [], []);
    const altered = (change: (s: Built['sheets'][number]) => Partial<Built['sheets'][number]>, name: string) =>
      failing(
        built,
        built.sheets.map((s) => (s.name === name ? { ...s, ...change(s) } : s)),
      );
    expect(
      altered(
        (s) => ({ columns: s.columns.map((c) => (c.header === 'Oil [bbl]' ? { ...c, format: null } : c)) }),
        'Day',
      ),
    ).toEqual([]);
    expect(
      altered(
        (s) => ({ columns: s.columns.map((c) => (c.header === 'oil [bbl]' ? { ...c, format: null } : c)) }),
        'Day',
      ),
    ).toEqual([['RB-XLSX-TYPES', 'Cells with the wrong storage type: Day!D2, Day!D3.']]);
    expect(altered(() => ({ page: { frozenColumns: 1 } }), 'Day')).toEqual([
      ['RB-XLSX-STRUCTURE', 'Workbook structure problems: the header of the Day sheet is not frozen at D2.'],
    ]);
    expect(altered(() => ({ filtered: true }), 'Report')).toEqual([
      ['RB-XLSX-STRUCTURE', 'Workbook structure problems: the Report sheet has a filter where none was written.'],
    ]);
    expect(altered(() => ({ filtered: false }), 'Notes')).toEqual([
      [
        'RB-XLSX-STRUCTURE',
        'Workbook structure problems: the filter of the Notes sheet does not cover its header and rows.',
      ],
    ]);
  });

  it('says on its Report sheet what it is of, and how many notes it leaves out', async () => {
    const d = await dataOf();
    expect(reportFacts(d)).toEqual([
      ['Report', 'daily report, 2026-03-02: the days 2026-03-01 to 2026-03-02'],
      ['Series', '2, named by well, area'],
      ['Value', 'oil [bbl]: Added up over the series and the days.'],
      ['Value', 'gas rate [MMscf/d]: Added up over the series; the mean over the days.'],
      ['Value', "gas rate, amount [MMscf]: The rate over each day's hours, added up over the series and the days."],
      ['Value', "stock [bbl]: Added up over the series; over the days, the last day's."],
      ['Rows read', '4, of the days with rows from 2026-03-01 to 2026-03-02'],
      ['Rows without a date', '0'],
    ]);
    const many = { ...d, report: { ...d.report, undated: 3, noteCount: d.notes.length + 5 } };
    expect(reportFacts(many).slice(-2)).toEqual([
      ['Rows without a date', '3, left out'],
      ['Notes', `${d.notes.length + 5}, of which the Notes sheet lists the first ${d.notes.length}`],
    ]);
  });
});
