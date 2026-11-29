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
  await view.getByTestId('tw-compare-key').getByRole('checkbox', { name: 'well_id' }).check();
  await view.getByTestId('tw-compare-totals').check();
  await view.getByTestId('tw-compare-run').click();
  await expect(summary).toContainText('Totals per well_id.');
  await expect(summary).toContainText('3 matched, 0 only on the left, 0 only on the right.');
  await expect(view.getByTestId('tw-compare-differences').locator('tbody tr')).toHaveCount(1);
});
