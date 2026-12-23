/** The daily or monthly report profile (SAD decision D-52): when it is offered, its names and its README. */
import { describe, expect, it } from 'vitest';
import { schemas, type ExportManifest, type ExportedReport } from '@tw/model';
import { readZip } from '@tw/io';
import { CTX, COLS, ROWS, datasetOf, inputOf, viewOf } from './__fixtures__/input';
import { buildExport, profileStatuses, renderReadme, reportBaseName } from './index';
import { safeBase } from './names';

const statusOf = (view: ReturnType<typeof viewOf>) =>
  profileStatuses(view, view.schema.crs).find((s) => s.profile.id === 'production-report');

/** The fixture's dataset without the columns of some types. */
const without = (...types: string[]) => {
  const kept = COLS.map((c, i) => ({ c, i })).filter(({ c }) => !types.includes(c.type));
  return viewOf(
    datasetOf(
      kept.map(({ c }) => c),
      ROWS.map((r) => kept.map(({ i }) => r[i] ?? null)),
    ),
  );
};

describe('the daily or monthly report profile', () => {
  it('needs a date column and a number column, and says how to get one', () => {
    expect(statusOf(viewOf(datasetOf()))).toMatchObject({
      available: true,
      profile: { id: 'production-report', label: 'Daily or monthly report (Excel)', dataExtension: '.xlsx' },
    });
    expect(statusOf(without('date'))).toMatchObject({ available: true });
    expect(statusOf(without('date', 'datetime'))).toMatchObject({
      available: false,
      reason: 'A daily or monthly report needs a date column, which says the day each row is of.',
      fix: 'Set the type of the column that holds the days to date.',
    });
    expect(statusOf(without('number', 'integer'))).toMatchObject({
      available: false,
      reason: 'A daily or monthly report needs a number column to report.',
      fix: 'Set the type of the columns that hold the values to number.',
    });
  });

  it('is written from a report that was worked out, and from nothing else', async () => {
    const input = inputOf(viewOf(datasetOf()), { profile: 'production-report' });
    await expect(buildExport(input, CTX)).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('names its package by its dataset, cut to leave room for the day or the month', () => {
    const day = { period: 'day' as const, of: '2026-12-05' };
    expect(reportBaseName({ name: 'Alpha Field', settings: day })).toBe('Alpha Field daily report 2026-12-05');
    expect(reportBaseName({ name: 'a/b', settings: { period: 'month', of: '2026-12' } })).toBe(
      'a_b monthly report 2026-12',
    );
    const long = reportBaseName({ name: 'n'.repeat(200), settings: day });
    expect(long).toBe(`${'n'.repeat(56)} daily report 2026-12-05`);
    expect([long.length, safeBase(long)]).toEqual([80, long]);
    // Half a character is no name a file system takes.
    expect(reportBaseName({ name: `${'n'.repeat(55)}🛢🛢`, settings: day })).toBe(
      `${'n'.repeat(55)} daily report 2026-12-05`,
    );
    expect(safeBase(`${'n'.repeat(79)}🛢`)).toBe('n'.repeat(79));
  });

  const report: ExportedReport = {
    settings: {
      period: 'month',
      of: '2026-03',
      date: 'c1',
      series: ['c0'],
      values: [{ column: 'c3', as: 'mean' }],
    },
    from: '2026-03-01',
    to: '2026-03-31',
    series: 2,
    rows: 60,
    undated: 1,
    notes: 4,
  };

  it('is described in the README and recorded in the manifest', async () => {
    const { manifest, bytes } = await buildExport(inputOf(viewOf(datasetOf()), { profile: 'csv' }), CTX);
    const monthly: ExportManifest = { ...manifest, profile: 'production-report', report };
    expect(renderReadme(monthly, [])).toContain(
      [
        'MONTHLY REPORT, 2026-03',
        '  The days 2026-03-01 to 2026-03-31. Series: 2. Rows read: 60.',
        '  Rows without a date, left out: 1. Notes: 4.',
        '  Summary: each value over all the series, and how it adds up. The only sheet with totals.',
        '  Month: each series over the month.',
        '  Days: each day of the month, over all the series.',
        '  Daily values: each series on each day of the month.',
      ].join('\n'),
    );
    // No other package says anything of a report; every one lists its data files.
    const readme = readZip(bytes as Uint8Array).readText('README.txt');
    expect(readme).not.toContain('REPORT');
    const [file] = manifest.files;
    expect(readme).toContain(`DATA FILES\n  data.csv  ${file?.size} bytes  SHA-256 ${file?.sha256}\n\nCOLUMNS\n`);

    const parses = (r: unknown) => schemas.exportManifest.safeParse({ ...monthly, report: r }).success;
    expect(parses(report)).toBe(true);
    expect(parses({ ...report, settings: { ...report.settings, of: null } })).toBe(false);
    expect(parses({ ...report, settings: { ...report.settings, of: '2026-03-01' } })).toBe(false);
    expect(parses({ ...report, settings: { ...report.settings, period: 'day', of: '2026-02-30' } })).toBe(false);
    expect(parses({ ...report, settings: { ...report.settings, values: [] } })).toBe(false);
    expect(parses({ ...report, extra: 1 })).toBe(false);
  });
});
