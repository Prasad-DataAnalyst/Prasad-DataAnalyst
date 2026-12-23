/**
 * Review › Compare… (FR-AUD-05, SAD decisions D-19 and D-51): two versions of one file by position
 * and as totals per well; and the volumes a historian's flow readings make per gas day against the
 * ones accounting reported, each meter and day within a tolerance.
 */
import { expect, test } from './fixtures';

test('two imports of one file compared by position, then as totals per well, with the edit explained', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.importFixture('csv_well_daily_golden.csv');
  await app.editCell(0, 'Pressure', '1860.5', 'Gauge re-read on site');

  await app.menu('Review', 'Compare…');
  const view = page.getByTestId('tw-compare-view');
  await view.getByTestId('tw-compare-left-dataset').selectOption('d1');
  await view.getByTestId('tw-compare-right-dataset').selectOption('d2');
  await view.getByTestId('tw-compare-run').click();
  const summary = view.getByTestId('tw-compare-summary');
  await expect(summary).toContainText('Rows matched by position.');
  await expect(summary).toContainText('1 values differ: Pressure (1).');
  const first = view.getByTestId('tw-compare-differences').locator('tbody tr').first();
  await expect(first).toHaveAttribute('data-kind', 'changed');
  await expect(first).toContainText(/Edited on the right in entry \d+ by Prasad: "Gauge re-read on site"\./);

  // The two sides as totals per well: one group differs, by the edit's half a psi.
  await view.getByTestId('tw-compare-add-key').click();
  await expect(view.getByTestId('tw-compare-key-0-left')).toHaveValue('well_id');
  await expect(view.getByTestId('tw-compare-key-0-right')).toHaveValue('well_id');
  await view.getByTestId('tw-compare-totals').check();
  await view.getByTestId('tw-compare-run').click();
  await expect(summary).toContainText('Totals per well_id.');
  await expect(summary).toContainText('3 matched, 0 only on the left, 0 only on the right.');
  await expect(view.getByTestId('tw-compare-differences').locator('tbody tr')).toHaveCount(1);
});

test("a historian's flow as volumes per gas day against the volumes accounting reported", async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_historian_gas_meters.csv');
  const flow = await app.columnId('Flow');
  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('day');
  await dialog.getByTestId('tw-resample-day-start').selectOption({ label: '05:00' });
  await dialog.getByTestId('tw-resample-clock-zone').check();
  await dialog.getByTestId('tw-resample-zone').selectOption('Europe/London');
  await dialog.getByTestId('tw-resample-0-method').selectOption('time_total');
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-1-column').selectOption(flow);
  await dialog.getByTestId('tw-resample-1-method').selectOption('time_covered');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Volumes per gas day');
  await expect(dialog).toBeHidden();
  await app.importFixture('csv_accounting_gas_days.csv');

  await app.menu('Review', 'Compare…');
  const view = page.getByTestId('tw-compare-view');
  await view.getByTestId('tw-compare-left-dataset').selectOption('d1');
  await view.getByTestId('tw-compare-right-dataset').selectOption('d2');
  // What a resampled dataset is compared by is its periods.
  await expect(view.getByTestId('tw-compare-left-stage')).toHaveValue('output');
  await expect(view.getByTestId('tw-compare-right-stage')).toHaveValue('working');
  await expect(view.getByTestId('tw-compare-key-0-left')).toHaveCount(0);

  // The meters match by name and the days by their role; the volume goes with the volume.
  await view.getByTestId('tw-compare-what-values').check();
  await expect(view.getByTestId('tw-compare-key-0-left')).toHaveValue('Meter');
  await expect(view.getByTestId('tw-compare-key-0-right')).toHaveValue('Meter');
  await expect(view.getByTestId('tw-compare-key-1-left')).toHaveValue('Period');
  await expect(view.getByTestId('tw-compare-key-1-right')).toHaveValue('Gas day');
  await expect(view.getByTestId('tw-compare-value-0-left')).toHaveValue('Flow (total over time)');
  await expect(view.getByTestId('tw-compare-value-0-right')).toHaveValue('Volume');

  // No tolerance is chosen for the analyst: without one the engine says what is missing.
  await view.getByTestId('tw-compare-run').click();
  await expect(page.getByRole('alert').first()).toContainText(
    'The tolerance of Flow (total over time) against Volume is not an amount, a percentage or both, each zero or more.',
  );
  await view.getByTestId('tw-compare-tolerance-0-percent').fill('1');
  await view.getByTestId('tw-compare-run').click();

  // Worked out from the two files alone, apart from Tracewell (tests/conformance/compare.test.ts).
  const summary = view.getByTestId('tw-compare-summary');
  await expect(summary.locator('li')).toHaveText([
    'Rows matched by Meter, Period = Gas day.',
    '15 matched, 3 only on the left, 2 only on the right.',
    "Flow (total over time) against Volume: 11 of 15 agree within 1% of the right's value.",
    'Flow (total over time) is converted from MMscf to Mscf.',
    'Flow (total over time) against Volume: 3 have a value only on the left, and 2 only on the right.',
    'Flow (total over time) against Volume: 3 of the 15 have values for only part of their time.',
  ]);
  const cells = (row: ReturnType<typeof summary.locator>) => row.locator('th, td');
  await expect(cells(view.getByTestId('tw-compare-values').locator('tbody tr'))).toHaveText([
    /^Flow \(total over time\) against Volume\s*totals in Mscf$/,
    /^11 of 15\s*3 covered in part$/,
    '701,092',
    '809,392',
    '-108,300',
    '-13.38%',
    '3 rows, 68,008',
    '2 rows, 110,459',
  ]);
  const meters = view.getByTestId('tw-compare-groups-0').locator('tbody tr');
  await expect(meters).toHaveCount(2);
  await expect(cells(meters.nth(0))).toContainText(['FT-101', '6 of 8', '', '', '', '-14.68%', '', '']);
  await expect(cells(meters.nth(1))).toContainText(['FT-102', '5 of 7', '', '', '', '-11.32%', '', '']);
  const days = view.getByTestId('tw-compare-groups-1').locator('tbody tr');
  await expect(days).toHaveCount(10);
  // The night the clocks went forward: a day of 23 hours, FT-101's flow lost for 5.5 of them.
  const lost = days.filter({ has: page.getByRole('rowheader', { name: '2026-03-28' }) });
  await expect(lost).toHaveAttribute('data-beyond', '');
  await expect(cells(lost).nth(1)).toHaveText(/^1 of 2\s*1 covered in part$/);
  const whole = days.filter({ has: page.getByRole('rowheader', { name: '2026-03-29' }) });
  await expect(whole).not.toHaveAttribute('data-beyond');

  const differences = view.getByTestId('tw-compare-differences').locator('tbody tr');
  await expect(differences).toHaveCount(9);
  const difference = (meter: string, day: string) => differences.filter({ hasText: `${meter}${day}` });
  await expect(cells(difference('FT-101', '2026-03-28'))).toHaveText([
    'FT-101',
    '2026-03-28',
    'Beyond the tolerance',
    '47,001.3',
    '61,939.0',
    '-14,937.7',
    '-24.12%',
    'On the left, 17.5 of the 23 hours have a value.',
  ]);
  // The volume accounting wrote with two digits exchanged, 42618 for 46218, has no reason to give.
  await expect(cells(difference('FT-102', '2026-03-30'))).toHaveText([
    'FT-102',
    '2026-03-30',
    'Beyond the tolerance',
    '46,228.0',
    '42,618.0',
    '+3,610.0',
    '+8.47%',
    '',
  ]);
  // The day it left out is on the left only.
  await expect(cells(difference('FT-102', '2026-03-31'))).toHaveText([
    'FT-102',
    '2026-03-31',
    'Only on the left',
    '43,673.8',
    '',
    '',
    '',
    '',
  ]);

  // The totals of the whole gas days per meter, within 5 % or 20 Mscf.
  await view.getByRole('button', { name: 'Remove key 2' }).click();
  for (const side of ['left', 'right']) {
    await view.getByTestId(`tw-compare-${side}-from`).fill('2026-03-26');
    await view.getByTestId(`tw-compare-${side}-to`).fill('2026-04-01');
  }
  await view.getByTestId('tw-compare-tolerance-0-percent').fill('5');
  await view.getByTestId('tw-compare-tolerance-0-amount').fill('20');
  await view.getByTestId('tw-compare-totals').check();
  await view.getByTestId('tw-compare-run').click();
  await expect(summary).toContainText('Totals per Meter.');
  await expect(summary).toContainText("1 of 2 agree within 5% of the right's value or 20 Mscf, whichever is larger.");
  await expect(differences).toHaveCount(1);
  await expect(differences).toContainText('FT-102');
});
