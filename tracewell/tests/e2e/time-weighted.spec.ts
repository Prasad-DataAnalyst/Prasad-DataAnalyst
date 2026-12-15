/**
 * Data › Resample… with time-weighted values (SAD decision D-45): two wells read at irregular
 * times, by day — the oil rate's total over time in barrels, the pressure's time-weighted mean and
 * the hours with a value, each reading held until the next, a straight line offered in its place;
 * and a daily report's dates by month, each date's value held for its day. The values are the ones
 * the conformance suite works by hand.
 */
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

const READINGS = [
  'Well,Time,Oil (bbl/d),WHP (psia)',
  'W-1,2026-03-01T00:00:00Z,1200,850',
  'W-1,2026-03-01T06:00:00Z,1000,860',
  'W-1,2026-03-01T18:00:00Z,,870',
  'W-1,2026-03-02T00:00:00Z,1100,880',
  'W-1,2026-03-02T12:00:00Z,1300,',
  'W-1,2026-03-04T12:00:00Z,900,900',
  'W-2,2026-03-01T12:00:00Z,600,500',
  'W-2,2026-03-01T12:00:00Z,640,510',
  'W-2,2026-03-02T04:00:00Z,480,530',
].join('\n');

const NUMBER_METHODS = [
  'Sum',
  'Mean',
  'Time-weighted mean',
  'Minimum',
  'Maximum',
  'First (earliest)',
  'Last (latest)',
  'Count of values',
  'Hours with a value',
];

/** The unit a column's header shows. */
function headerUnit(page: Page, name: string) {
  return page
    .locator('[role="columnheader"]')
    .filter({ has: page.locator('.tw-colhead-text', { hasText: name }) })
    .locator('.tw-colhead-unit');
}

const cell = (n: number | null) => (n === null ? 'empty' : `n:${n}`);

test("two wells by day: the oil's total over time in barrels, the pressure's time-weighted mean, the hours with a value", async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText('wells.csv', READINGS);
  const [well, oil, whp] = [await app.columnId('Well'), await app.columnId('Oil'), await app.columnId('WHP')];

  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('day');
  await dialog.getByTestId(`tw-resample-series-${well}`).check();
  await dialog.getByTestId('tw-resample-0-column').selectOption(oil);
  const total = dialog.getByTestId('tw-resample-0-method');
  // A rate of the registry has a total over time, an amount in its unit's, and no sum.
  await expect(total.locator('option')).toHaveText([
    'Mean',
    'Time-weighted mean',
    'Total over time (amount)',
    'Minimum',
    'Maximum',
    'First (earliest)',
    'Last (latest)',
    'Count of values',
    'Hours with a value',
  ]);
  // How values go between readings is asked only for a time-weighted value, and is step at first.
  const between = dialog.getByRole('group', { name: 'Between readings' });
  await expect(between).toHaveCount(0);
  await total.selectOption('time_total');
  await expect(between).toBeVisible();
  await expect(dialog.getByTestId('tw-resample-interpolation-step')).toBeChecked();
  const preview = dialog.getByTestId('tw-resample-preview');
  await expect(preview).toHaveText(
    'Resample by day per Well: Oil (total over time); empty days marked; values held from each reading to the next — makes 6 rows.',
  );

  // A pressure is not a rate: it has a time-weighted mean and no total over time.
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-1-column').selectOption(whp);
  await expect(dialog.getByTestId('tw-resample-1-method').locator('option')).toHaveText(NUMBER_METHODS);
  await dialog.getByTestId('tw-resample-1-method').selectOption('time_mean');
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-2-column').selectOption(oil);
  await dialog.getByTestId('tw-resample-2-method').selectOption('time_covered');
  const values = 'Oil (total over time), WHP (time-weighted mean), Oil (hours with a value)';
  await expect(preview).toHaveText(
    `Resample by day per Well: ${values}; empty days marked; values held from each reading to the next — makes 6 rows.`,
  );
  await dialog.getByTestId('tw-resample-interpolation-linear').check();
  await expect(preview).toHaveText(
    `Resample by day per Well: ${values}; empty days marked; values in a straight line from each reading to the next — makes 6 rows.`,
  );
  // Without a time-weighted value the question goes, and comes back as it was left.
  await total.selectOption('mean');
  await dialog.getByTestId('tw-resample-1-method').selectOption('mean');
  await dialog.getByTestId('tw-resample-2-method').selectOption('count');
  await expect(between).toHaveCount(0);
  await expect(preview).toHaveText(
    'Resample by day per Well: Oil (mean), WHP (mean), Oil (count); empty days marked — makes 6 rows.',
  );
  await total.selectOption('time_total');
  await dialog.getByTestId('tw-resample-1-method').selectOption('time_mean');
  await dialog.getByTestId('tw-resample-2-method').selectOption('time_covered');
  await expect(dialog.getByTestId('tw-resample-interpolation-linear')).toBeChecked();
  await dialog.getByTestId('tw-resample-interpolation-step').check();
  await expect(preview).toHaveText(
    `Resample by day per Well: ${values}; empty days marked; values held from each reading to the next — makes 6 rows.`,
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Daily allocation');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Resample by day');

  // W-1 on 1 March: 1,200 bbl/d for 6 hours and 1,000 for 12, then no rate for 6 hours: 800 bbl
  // in 18 hours with a value. The last reading holds for no time; 3 March is a gap, its rate held.
  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  await expect(page.locator('.tw-grid-view .tw-view-meta')).toContainText('6 rows');
  await expect(headerUnit(page, 'Oil (total over time)')).toHaveText('[bbl]');
  await expect(headerUnit(page, 'WHP (time-weighted mean)')).toHaveText('[psia]');
  await expect(headerUnit(page, 'Oil (hours with a value)')).toHaveText('[h]');
  const [period, gap] = [await app.columnId('Period'), await app.columnId('Gap')];
  const days = [
    ['W-1', '2026-03-01', 800, 860, 18, false],
    ['W-1', '2026-03-02', 1200, 880, 24, false],
    ['W-1', '2026-03-03', 1300, null, 24, true],
    ['W-1', '2026-03-04', 650, null, 12, false],
    ['W-2', '2026-03-01', 320, 510, 12, false],
    ['W-2', '2026-03-02', 320 / 3, 510, 4, false],
  ] as const;
  for (const [row, [name, day, barrels, pressure, hours, empty]] of days.entries()) {
    await expect(page.getByTestId(`tw-cell-${row}-${well}`)).toHaveAttribute('title', `s:${name}`);
    await expect(page.getByTestId(`tw-cell-${row}-${period}`)).toHaveAttribute('title', `d:${day}`);
    await expect(page.getByTestId(`tw-cell-${row}-${oil}~agg-time_total`)).toHaveAttribute('title', cell(barrels));
    await expect(page.getByTestId(`tw-cell-${row}-${whp}~agg-time_mean`)).toHaveAttribute('title', cell(pressure));
    await expect(page.getByTestId(`tw-cell-${row}-${oil}~agg-time_covered`)).toHaveAttribute('title', cell(hours));
    await expect(page.getByTestId(`tw-cell-${row}-${gap}`)).toHaveAttribute('title', empty ? 'b:1' : 'b:0');
  }
});

test("a daily report's dates by month, each date's value held for its day", async ({ app, page }) => {
  await app.open();
  await app.importText(
    'report.csv',
    [
      'Day,Oil (bbl/d)',
      '2026-01-30,1000',
      '2026-01-31,1100',
      '2026-02-01,1200',
      '2026-02-03,1300',
      '2026-02-03,1400',
    ].join('\n'),
  );
  const oil = await app.columnId('Oil');

  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await expect(dialog.getByTestId('tw-resample-interval')).toHaveValue('month');
  const hint = dialog.getByText(
    "A time-weighted value weighs each date's value by the day it holds for; a date with no row has no value.",
  );
  await expect(hint).toHaveCount(0);
  await dialog.getByTestId('tw-resample-0-method').selectOption('time_total');
  // A date's value holds for its day, so there is nothing to ask about between readings.
  await expect(hint).toBeVisible();
  await expect(dialog.getByRole('group', { name: 'Between readings' })).toHaveCount(0);
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-1-method').selectOption('time_mean');
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-2-method').selectOption('time_covered');
  await expect(dialog.getByTestId('tw-resample-preview')).toHaveText(
    "Resample by month: Oil (total over time), Oil (time-weighted mean), Oil (hours with a value); empty months marked; each date's value held for its day — makes 2 rows.",
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Monthly report');
  await expect(dialog).toBeHidden();

  // January: 1,000 and 1,100 bbl over 48 hours; February: 1,200 bbl, then 1,400, the last row of
  // 3 February, and no value for 2 February, which has no row.
  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  await expect(page.locator('.tw-grid-view .tw-view-meta')).toContainText('2 rows');
  const [period, rows] = [await app.columnId('Period'), await app.columnId('Rows')];
  const months = [
    ['2026-01-01', 2100, 1050, 48, 2],
    ['2026-02-01', 2600, 1300, 48, 3],
  ] as const;
  for (const [row, [month, barrels, mean, hours, count]] of months.entries()) {
    await expect(page.getByTestId(`tw-cell-${row}-${period}`)).toHaveAttribute('title', `d:${month}`);
    await expect(page.getByTestId(`tw-cell-${row}-${oil}~agg-time_total`)).toHaveAttribute('title', cell(barrels));
    await expect(page.getByTestId(`tw-cell-${row}-${oil}~agg-time_mean`)).toHaveAttribute('title', cell(mean));
    await expect(page.getByTestId(`tw-cell-${row}-${oil}~agg-time_covered`)).toHaveAttribute('title', cell(hours));
    await expect(page.getByTestId(`tw-cell-${row}-${rows}`)).toHaveAttribute('title', cell(count));
  }
});
