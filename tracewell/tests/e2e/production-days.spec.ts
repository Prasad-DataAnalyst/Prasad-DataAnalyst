/**
 * Data › Resample… with production days (SAD decision D-44): a meter's volumes by gas day from 06:00
 * in Berlin through the night the clocks went back, whose day has 25 hours; a zone's clocks
 * waiting for a zone; and times before the zone registry's first year refused, with their reason,
 * then resampled at a fixed offset, which holds for any year.
 */
import { expect, test } from './fixtures';

const METER = [
  'Time,Volume (m3)',
  '2026-10-24T03:00:00Z,1',
  '2026-10-24T04:00:00Z,2',
  '2026-10-25T04:30:00Z,4',
  '2026-10-25T05:00:00Z,8',
  '2026-10-26T04:59:00Z,16',
  '2026-10-26T05:00:00Z,32',
].join('\n');

test("a meter's volumes by gas day from 06:00 in Berlin, the day the clocks went back 25 hours long", async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText('meter.csv', METER);
  const volume = await app.columnId('Volume');

  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('day');
  await dialog.getByTestId('tw-resample-0-method').selectOption('sum');
  // Days start at midnight UTC until another hour or other clocks are chosen.
  await expect(dialog.getByTestId('tw-resample-day-start')).toHaveValue('0');
  await expect(dialog.getByTestId('tw-resample-clock-utc')).toBeChecked();
  const preview = dialog.getByTestId('tw-resample-preview');
  await expect(preview).toHaveText('Resample by day: Volume (sum); empty days marked — makes 3 rows.');

  await dialog.getByTestId('tw-resample-day-start').selectOption({ label: '06:00' });
  await expect(preview).toHaveText(
    'Resample by day: Volume (sum); empty days marked; days start at 06:00 UTC — makes 3 rows.',
  );
  // A zone's clocks wait for a zone: none is chosen for the user.
  await dialog.getByTestId('tw-resample-clock-zone').check();
  await expect(preview).toHaveText('Choose the time zone whose clocks the days are counted on.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-resample-zone').selectOption('Europe/Berlin');
  await expect(dialog.getByTestId('tw-resample-zone').locator('option:checked')).toHaveText(
    /^Europe\/Berlin.* \(UTC\+01:00 CET, UTC\+02:00 CEST\)$/,
  );
  await expect(dialog.getByText(/^Time zones of the IANA Time Zone Database, release 2026e/)).toBeVisible();
  await expect(preview).toHaveText(
    'Resample by day: Volume (sum); empty days marked; days start at 06:00 in Europe/Berlin — makes 4 rows.',
  );

  // Hours are UTC's, so an hourly resample has no days to start.
  await dialog.getByTestId('tw-resample-interval').selectOption('hour');
  await expect(dialog.getByTestId('tw-resample-day-start')).toHaveCount(0);
  await expect(dialog.getByTestId('tw-resample-clock-zone')).toHaveCount(0);
  await dialog.getByTestId('tw-resample-interval').selectOption('day');
  await expect(dialog.getByTestId('tw-resample-zone')).toHaveValue('Europe/Berlin');

  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Gas days for the nomination report');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Resample by day');

  // The gas day of 24 October runs from 04:00 UTC that day to 05:00 UTC the next.
  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  await expect(page.locator('.tw-grid-view .tw-view-meta')).toContainText('4 rows');
  const [period, rows] = [await app.columnId('Period'), await app.columnId('Rows')];
  const days = [
    ['2026-10-23', 1, 1],
    ['2026-10-24', 6, 2],
    ['2026-10-25', 24, 2],
    ['2026-10-26', 32, 1],
  ] as const;
  for (const [row, [day, sum, count]] of days.entries()) {
    await expect(page.getByTestId(`tw-cell-${row}-${period}`)).toHaveAttribute('title', `d:${day}`);
    await expect(page.getByTestId(`tw-cell-${row}-${volume}~agg-sum`)).toHaveAttribute('title', `n:${sum}`);
    await expect(page.getByTestId(`tw-cell-${row}-${rows}`)).toHaveAttribute('title', `n:${count}`);
  }
});

test("times before the registry's first year are refused on a zone's clocks, and resampled at a fixed offset", async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText(
    'old-meter.csv',
    ['Time,Volume (m3)', '1969-12-31T23:00:00Z,1', '1970-01-01T23:00:00Z,2'].join('\n'),
  );

  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('day');
  await dialog.getByTestId('tw-resample-0-method').selectOption('sum');
  await dialog.getByTestId('tw-resample-day-start').selectOption({ label: '09:00' });
  await dialog.getByTestId('tw-resample-clock-zone').check();
  await dialog.getByTestId('tw-resample-country').selectOption({ label: 'United States' });
  await dialog.getByTestId('tw-resample-zone').selectOption('America/Chicago');
  const preview = dialog.getByTestId('tw-resample-preview');
  await expect(preview).toContainText(
    'Time holds times outside the years the time-zone registry holds for America/Chicago, 1970 to 2037 in UTC: 1 in all, the first 1969-12-31 23:00:00 UTC on row 1.',
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();

  // A fixed offset holds for any year, and its clocks never change.
  await dialog.getByTestId('tw-resample-clock-fixed').check();
  await dialog.getByTestId('tw-resample-offset').selectOption('UTC-06:00');
  await expect(dialog.getByText('A fixed offset holds for any year, and its clocks never change.')).toBeVisible();
  await expect(preview).toHaveText(
    'Resample by day: Volume (sum); empty days marked; days start at 09:00 in UTC-06:00 — makes 2 rows.',
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Gas days at Central Standard Time');
  await expect(dialog).toBeHidden();

  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  const period = await app.columnId('Period');
  await expect(page.getByTestId(`tw-cell-0-${period}`)).toHaveAttribute('title', 'd:1969-12-31');
  await expect(page.getByTestId(`tw-cell-1-${period}`)).toHaveAttribute('title', 'd:1970-01-01');
});
