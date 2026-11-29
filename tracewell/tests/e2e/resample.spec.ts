import { readFileSync } from 'node:fs';
import { fixturePath } from './files';
import { expect, test } from './fixtures';

test('monthly values per well from Data › Resample…, the last step, its periods in the output', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const [oil, pressure] = [await app.columnId('Oil'), await app.columnId('Pressure')];

  await app.menu('Data', 'Resample…');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('month');
  await dialog.getByTestId('tw-resample-0-column').selectOption(oil);
  await dialog.getByTestId('tw-resample-0-method').selectOption('mean');
  // A rate has no sum, so the dialog does not offer one.
  await expect(dialog.getByTestId('tw-resample-0-method').locator('option[value="sum"]')).toHaveCount(0);
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-1-column').selectOption(pressure);
  await dialog.getByTestId('tw-resample-1-method').selectOption('max');
  await dialog.getByTestId('tw-resample-gaps-mark').check();
  await expect(dialog.getByTestId('tw-resample-preview')).toContainText(
    'Resample by month per well_id: Oil (mean), Pressure (max); empty months marked — makes 9 rows.',
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Monthly report');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Resample by month');

  // The output is the periods: three wells by three months, each value as the rules say.
  await page.getByTestId('tw-grid-stage').getByRole('radio', { name: 'Output' }).click();
  await expect(page.locator('.tw-grid-view .tw-view-meta')).toContainText('9 rows');
  const lines = readFileSync(fixturePath('csv_well_daily_golden.csv'), 'utf8')
    .split(/\r?\n/)
    .slice(1)
    .filter((l) => l.startsWith('NS-A01,2025-12-'));
  const mean = lines.map((l) => Number(l.split(',')[6])).reduce((a, b) => a + b, 0) / lines.length;
  await expect(page.getByTestId(`tw-cell-0-${oil}~agg-mean`)).toHaveAttribute('title', new RegExp(`n:${mean}\\b`));
  await expect(page.getByTestId(`tw-cell-0-${await app.columnId('Rows')}`)).toHaveAttribute(
    'title',
    new RegExp(`n:${lines.length}\\b`),
  );

  // Nothing comes after a resample: a filter is refused, with the way out.
  await app.menu('Data', 'Filter…');
  const filter = page.getByTestId('tw-filter-dialog');
  await filter.getByTestId('tw-filter-0-column').selectOption(await app.columnId('well_id'));
  await filter.getByTestId('tw-filter-0-value').fill('NS-A01');
  await expect(filter.getByTestId('tw-filter-preview')).toContainText(
    'The output is resampled by step s1, which is the last step.',
  );
  await expect(filter.getByTestId('tw-dialog-apply')).toBeDisabled();
  await filter.getByTestId('tw-dialog-cancel').click();
});
