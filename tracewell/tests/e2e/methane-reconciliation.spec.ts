/**
 * The reconciliation settings (FR-MET-04 to FR-MET-07, SAD decision D-36), in both editions: a new
 * project offered the last whole calendar year, settings refused with the engine's words, set with
 * a reason, changed, named in the log, and saved with the project.
 */
import { expect, test } from './fixtures';

test('the reconciliation settings are offered for a year, refused with a reason, set, changed, logged and saved', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Methane', 'Reconciliation settings…');
  const dialog = page.getByTestId('tw-reconciliation-dialog');
  // A project without settings is offered the last whole calendar year and the usual values.
  await expect(dialog.getByTestId('tw-reconciliation-unset')).toBeVisible();
  const year = new Date().getUTCFullYear() - 1;
  await expect(dialog.getByTestId('tw-reconciliation-from')).toHaveValue(`${year}-01-01`);
  await expect(dialog.getByTestId('tw-reconciliation-to')).toHaveValue(`${year}-12-31`);
  await expect(dialog.getByTestId('tw-reconciliation-uncertainty')).toHaveValue('30');
  await expect(dialog.getByTestId('tw-reconciliation-iterations')).toHaveValue('10000');
  await expect(dialog.getByTestId('tw-reconciliation-seed')).toHaveValue('1');

  // Too few draws: the engine says why, and nothing is recorded.
  await dialog.getByTestId('tw-reconciliation-from').fill('2025-04-01');
  await dialog.getByTestId('tw-reconciliation-to').fill('2026-03-31');
  await dialog.getByTestId('tw-reconciliation-iterations').fill('50');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Reporting year to March');
  await expect(dialog.getByRole('alert')).toContainText(
    'The reconciliation settings are not valid: the number of draws is not a whole number from 100 to 100000.',
  );
  await dialog.getByTestId('tw-reconciliation-iterations').fill('2000');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Reporting year to March');
  await expect(dialog).toBeHidden();

  // The settings come back as set; the same settings cannot be applied again.
  await app.menu('Methane', 'Reconciliation settings…');
  await expect(dialog.getByTestId('tw-reconciliation-unset')).toHaveCount(0);
  await expect(dialog.getByTestId('tw-reconciliation-from')).toHaveValue('2025-04-01');
  await expect(dialog.getByTestId('tw-reconciliation-to')).toHaveValue('2026-03-31');
  await expect(dialog.getByTestId('tw-reconciliation-iterations')).toHaveValue('2000');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-reconciliation-uncertainty').fill('45');
  await dialog.getByTestId('tw-reconciliation-seed').fill('7');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Second draw set for the verifier');
  await expect(dialog).toBeHidden();

  // The log names the period first set, then the settings the change altered.
  await page.getByRole('tab', { name: 'Log' }).click();
  const entries = page.locator('tr[data-action="project.reconciliation"]');
  await expect(entries).toHaveCount(2);
  await expect(entries.filter({ hasText: 'Reporting year to March' })).toContainText('2025-04-01 to 2026-03-31');
  await expect(entries.filter({ hasText: 'Second draw set for the verifier' })).toContainText(
    "inventory's uncertainty and seed",
  );

  // The settings are saved with the project and come back when it is opened.
  const { path } = await app.saveProject();
  await app.openProject(path);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await app.menu('Methane', 'Reconciliation settings…');
  await expect(dialog.getByTestId('tw-reconciliation-uncertainty')).toHaveValue('45');
  await expect(dialog.getByTestId('tw-reconciliation-seed')).toHaveValue('7');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
});
