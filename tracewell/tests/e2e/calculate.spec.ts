import { readFileSync } from 'node:fs';
import { fixturePath } from './files';
import { expect, test } from './fixtures';

test('GOR from Data › Calculate column…, its values in the grid, and a sum of unlike quantities refused', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const [gas, oil, pressure] = [await app.columnId('Gas'), await app.columnId('Oil'), await app.columnId('Pressure')];

  await app.menu('Data', 'Calculate column…');
  const dialog = page.getByTestId('tw-calculate-dialog');
  await dialog.getByTestId('tw-calculate-name').fill('GOR');
  await dialog.getByTestId('tw-calculate-0-source').selectOption(gas);
  await dialog.getByTestId('tw-calculate-add').click();
  await dialog.getByTestId('tw-calculate-1-op').selectOption('divide');
  await dialog.getByTestId('tw-calculate-1-source').selectOption(oil);
  await expect(dialog.getByTestId('tw-calculate-preview')).toContainText('Calculate GOR = Gas ÷ Oil (no unit)');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Gas-oil ratio for the review');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Calculate GOR');

  // Each value is the row's gas over its oil, as JavaScript divides them.
  const first = (readFileSync(fixturePath('csv_well_daily_golden.csv'), 'utf8').split(/\r?\n/)[1] as string).split(',');
  const ratio = Number(first[7]) / Number(first[6]);
  await expect(page.getByTestId(`tw-cell-0-${gas}~calc_GOR`)).toHaveAttribute('title', `n:${ratio}`);

  // Pressure plus oil has no meaning, so the dialog says why and does not apply it.
  await app.menu('Data', 'Calculate column…');
  await dialog.getByTestId('tw-calculate-name').fill('Nonsense');
  await dialog.getByTestId('tw-calculate-0-source').selectOption(pressure);
  await dialog.getByTestId('tw-calculate-add').click();
  await dialog.getByTestId('tw-calculate-1-op').selectOption('add');
  await dialog.getByTestId('tw-calculate-1-source').selectOption(oil);
  await expect(dialog.getByTestId('tw-calculate-preview')).toContainText(
    'Pressure measures absolute pressure and Oil measures volume flow rate: they cannot be added.',
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-dialog-cancel').click();
});
