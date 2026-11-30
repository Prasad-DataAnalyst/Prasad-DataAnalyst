import { expect, test } from './fixtures';

test('the operator of each well joined onto daily production from Data › Join columns…', async ({ app, page }) => {
  await app.open();
  await app.importFixture('gpkg_wells_points_wgs84.gpkg');
  await app.importFixture('csv_well_daily_golden.csv');
  const well = await app.columnId('well_id');

  await app.menu('Data', 'Join columns…');
  const dialog = page.getByTestId('tw-join-dialog');
  // The well list is the only other dataset, matched on the well_id both name alike.
  await dialog.getByRole('checkbox', { name: 'operator' }).check();
  await dialog.getByRole('textbox', { name: 'Name of operator here' }).fill('Operator');
  const preview = dialog.getByTestId('tw-join-preview');
  await expect(preview).toContainText(/Join .+ on well_id: Operator — 0 rows find no match\./);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Operator for the monthly report');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Join Operator');

  // NS-A01, the first well of the day, is Forties Oil's.
  await expect(page.getByTestId(`tw-cell-0-${well}~join_Operator`)).toHaveAttribute('title', 's:Forties Oil');
});
