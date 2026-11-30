import { expect, test } from './fixtures';

test('a contract from File › Conventions…, a dataset placed under it from Data › Contract…, its conventions in the status bar', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const status = page.getByTestId('tw-status-conventions');
  await expect(status).toHaveText('Conventions: not set');

  // A sales agreement at 60 °F, in MMBtu.
  await app.menu('File', 'Conventions…');
  const conventions = page.getByTestId('tw-conventions-dialog');
  await conventions.getByTestId('tw-conventions-target').selectOption('#new');
  await conventions.getByTestId('tw-conventions-contract-name').fill('Buyer A GSA');
  await conventions.getByTestId('tw-conventions-conditions').selectOption('std-60F-14.696psia');
  await conventions.getByTestId('tw-conventions-energy').selectOption('MMBtu');
  await conventions.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Buyer A gas sales agreement');
  await expect(conventions).toBeHidden();
  // The dataset still works to the project's conventions.
  await expect(status).toHaveText('Conventions: not set');

  await app.menu('Data', 'Contract…');
  const contract = page.getByTestId('tw-contract-dialog');
  await contract.getByRole('radio', { name: /Contract Buyer A GSA/ }).check();
  await contract.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Metered for Buyer A');
  await expect(contract).toBeHidden();
  await expect(status).toHaveText('Conventions (Buyer A GSA): 60 °F / 14.696 psia · MMBtu');
  await expect(status).toHaveAttribute('title', /standard conditions 60 °F and 14\.696 psia/);

  // A contract a dataset is under cannot be removed.
  await app.menu('File', 'Conventions…');
  await conventions.getByTestId('tw-conventions-target').selectOption('Buyer A GSA');
  await conventions.getByTestId('tw-conventions-remove').click();
  await app.giveReason('Agreement ended');
  await expect(
    conventions.getByText(/works to contract Buyer A GSA, so the contract cannot be removed\./),
  ).toBeVisible();
});
