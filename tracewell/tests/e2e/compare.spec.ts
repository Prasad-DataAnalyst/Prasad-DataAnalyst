/**
 * Review › Compare… (FR-AUD-05, SAD decisions D-19, D-51 and D-55): two versions of one file by
 * position and as totals per well; the volumes a historian's flow readings make per gas day against
 * the ones accounting reported, each meter and day within a tolerance; and LNG cargoes as the ship and
 * the terminal have them, with where the energies' difference comes from.
 */
import type { Locator } from '@playwright/test';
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

test('LNG cargoes as the ship and the terminal have them, and what makes their energies differ', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_lng_cargo_register.csv');
  // The register has the volumes on board; what each cargo gave is worked out from them.
  await app.menu('Data', 'LNG energy…');
  const dialog = page.getByTestId('tw-lng-dialog');
  await dialog.getByTestId('tw-lng-transfer').selectOption('unloading');
  await dialog.getByTestId('tw-gas-temperature-combustion').selectOption('15');
  await dialog.getByTestId('tw-lng-gas').selectOption('methane');
  await dialog.getByTestId('tw-gas-temperature-metering').selectOption('15');
  await dialog.getByTestId('tw-lng-energy-unit').selectOption('MMBtu');
  await dialog.getByRole('checkbox', { name: 'Volume transferred' }).check();
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The volume each cargo gave');
  await expect(dialog).toBeHidden();
  await app.importFixture('csv_lng_shore_register.csv');

  await app.menu('Review', 'Compare…');
  const view = page.getByTestId('tw-compare-view');
  await view.getByTestId('tw-compare-left-dataset').selectOption('d1');
  await view.getByTestId('tw-compare-right-dataset').selectOption('d2');
  await view.getByTestId('tw-compare-what-values').check();

  // The cargoes match by their numbers; the energy is compared with all that it is worked out from.
  await expect(view.getByTestId('tw-compare-key-0-left')).toHaveValue('Cargo');
  await expect(view.getByTestId('tw-compare-key-0-right')).toHaveValue('Cargo number');
  await expect(view.getByTestId('tw-compare-key-1-left')).toHaveCount(0);
  const pairs = [
    ['Calculated volume', 'Volume received', '0.2'],
    ['Density', 'Density', '0.1'],
    ['GCV', 'GCV', '0.05'],
    ['Energy delivered', 'Energy received', '0.2'],
  ] as const;
  for (const [i, [left, right, percent]] of pairs.entries()) {
    await expect(view.getByTestId(`tw-compare-value-${i}-left`)).toHaveValue(left);
    await expect(view.getByTestId(`tw-compare-value-${i}-right`)).toHaveValue(right);
    await view.getByTestId(`tw-compare-tolerance-${i}-percent`).fill(percent);
  }
  const split = view.getByTestId('tw-compare-split');
  await expect(split.locator('option')).toHaveText([
    'Energy delivered by Calculated volume × Density × GCV',
    'Do not split a difference',
  ]);
  await view.getByTestId('tw-compare-run').click();

  // Worked out from the two files alone, by exact fractions, apart from Tracewell.
  const summary = view.getByTestId('tw-compare-summary').locator('li');
  await expect(summary.filter({ hasText: / agree within / })).toHaveText([
    "Calculated volume against Volume received: 8 of 13 agree within 0.2% of the right's value.",
    "Density: 12 of 14 agree within 0.1% of the right's value.",
    "GCV: 14 of 15 agree within 0.05% of the right's value.",
    "Energy delivered against Energy received: 9 of 15 agree within 0.2% of the right's value.",
  ]);
  const energies = 'Energy delivered against Energy received';
  await expect(summary.filter({ hasText: energies })).toHaveText([
    `${energies}: 9 of 15 agree within 0.2% of the right's value.`,
    `${energies}: 1 have a value only on the left, and 1 only on the right.`,
    `${energies}: neither side states the combustion reference temperature; 15 °C instead of 25 °C alone gives about 0.1% more.`,
    `${energies}: the difference is split by the factors Calculated volume × Density × GCV on 12 rows; 3 more lack one of them on a side.`,
    `${energies}: the largest part of the difference lies beyond these factors.`,
  ]);
  const cells = (row: Locator) => row.locator('th, td');
  const whole = view.getByTestId('tw-compare-split-all').locator('tbody tr');
  await expect(cells(whole.nth(4))).toHaveText(['Beyond these factors', '-833,614', '-48,946', '-784,668', '-5.94%']);
  const by = (key: number, name: string) =>
    cells(
      view
        .getByTestId(`tw-compare-split-groups-${key}`)
        .locator('tbody tr')
        .filter({ has: page.getByRole('rowheader', { name }) }),
    );
  await expect(view.getByTestId('tw-compare-split-groups-0').locator('tbody tr')).toHaveCount(17);
  await expect(by(0, '26-015')).toHaveText([
    '26-015',
    '-70.77%-791,760',
    '-0.25%-2,822',
    '0.00%+25',
    '0.00%-41',
    '-70.51%-788,922',
  ]);

  // That cargo's energy is far too small, by neither its volume nor its quality: it was written in MWh.
  // The comparison is still there once the cell is corrected, says it is out of date, and is made again.
  await page.getByRole('tab', { name: 'csv_lng_cargo_register', exact: true }).click();
  await app.editCell(14, 'Energy delivered', '3807995', 'Was in MWh');
  await page.getByRole('tab', { name: 'Compare', exact: true }).click();
  const stale = view.getByTestId('tw-compare-stale');
  await expect(stale).toHaveText(
    'The project has changed since this comparison was made. Compare again to include the change.',
  );
  await expect(by(0, '26-015').nth(1)).toContainText('-70.77%');
  await expect(view.getByTestId('tw-compare-tolerance-3-percent')).toHaveValue('0.2');
  await view.getByTestId('tw-compare-add-key').click();
  await expect(view.getByTestId('tw-compare-key-1-left')).toHaveValue('Ship');
  await expect(view.getByTestId('tw-compare-key-1-right')).toHaveValue('Vessel');
  await view.getByTestId('tw-compare-run').click();
  await expect(summary.last()).toHaveText(
    `${energies}: the largest part of the difference comes from Calculated volume.`,
  );
  await expect(stale).toBeHidden();
  await expect(cells(whole.nth(0))).toHaveText([
    'Calculated volume × Density × GCV',
    '13,262,668',
    '13,267,376',
    '-4,708',
    '-0.04%',
  ]);
  await expect(cells(whole.nth(1))).toHaveText(['from Calculated volume', '', '', '-15,046', '-0.11%']);
  await expect(cells(whole.nth(2))).toHaveText(['from Density', '', '', '+11,591', '+0.09%']);
  await expect(cells(whole.nth(3))).toHaveText(['from GCV', '', '', '-1,252', '-0.01%']);
  await expect(cells(whole.nth(4))).toHaveText(['Beyond these factors', '-44,672', '-48,946', '+4,274', '+0.03%']);
  await expect(cells(whole.nth(5))).toHaveText([
    `${energies}totals in MWh, 12 rows split`,
    '13,217,996',
    '13,218,430',
    '-434',
    '0.00%',
  ]);

  // The whole hides one ship, which measures a quarter of a percent less than the terminal each time.
  await expect(by(1, 'Tern')).toHaveText([
    'Tern',
    '-0.25%-11,120',
    '-0.25%-11,231',
    '0.00%+75',
    '0.00%-0.16',
    '0.00%+37',
  ]);
  await expect(by(1, 'Fulmar')).toHaveText([
    'Fulmar1 row lacks a factor',
    '+0.02%+595',
    '-0.11%-3,674',
    '+0.13%+4,392',
    '0.00%-168',
    '0.00%+45',
  ]);
  // One energy was worked out at the density of the day the LNG was loaded, and one has the gas left in.
  await expect(by(0, '26-003').nth(1)).toContainText('+0.75%');
  await expect(by(0, '26-003').nth(3)).toContainText('+0.74%');
  await expect(by(0, '26-010').nth(1)).toContainText('+0.36%');
  await expect(by(0, '26-010').nth(5)).toContainText('+0.37%');
  // Its volume was measured warmer there: more of it at a lower density, and the energy agrees.
  await expect(by(0, '26-013')).toHaveText([
    '26-013',
    '-0.01%-62',
    '-0.37%-4,283',
    '+0.37%+4,240',
    '0.00%-42',
    '0.00%+23',
  ]);
  // The parts a cargo's difference mostly is, where it is beyond the tolerance, stand out.
  await expect(view.getByTestId('tw-compare-split-groups-0').locator('strong')).toHaveText([
    '+0.74%',
    '-0.25%',
    '-0.25%',
    '+0.37%',
    '-0.25%',
    '-0.25%',
  ]);
  const listed = view.getByTestId('tw-compare-differences').locator('tbody tr');
  await expect(listed.filter({ hasText: '26-010' })).toContainText(
    'Calculated volume -0.01% · Density 0.00% · GCV -0.01% · beyond them +0.37%',
  );

  // Without a split the energies are only compared; the figures made before stay until then.
  await split.selectOption({ label: 'Do not split a difference' });
  await expect(stale).toHaveText('This comparison was made with other settings. Compare again to use those above.');
  await view.getByTestId('tw-compare-run').click();
  await expect(stale).toBeHidden();
  await expect(view.getByTestId('tw-compare-split-all')).toHaveCount(0);
  await expect(view.getByTestId('tw-compare-values').locator('tbody tr')).toHaveCount(4);

  // A tab opened anew starts with what suits the two datasets.
  await page.getByRole('tab', { name: 'Compare', exact: true }).press('Delete');
  await expect(view).toHaveCount(0);
  await app.menu('Review', 'Compare…');
  await expect(view.getByTestId('tw-compare-what-columns')).toBeChecked();
  await expect(view.getByTestId('tw-compare-summary')).toHaveCount(0);
});
