/**
 * The attribution settings and the wind direction column (FR-MET-03, SAD decision D-38), in both
 * editions: a new project offered the usual settings, settings refused with the engine's words,
 * set with a reason, changed, named in the log and saved with the project; and measurements given
 * the column of the directions the wind blew from, which only a column of numbers with no unit fits.
 */
import { expect, test } from './fixtures';

const SURVEY = [
  'Tag,Rate (kg/h),Detected at,Wind direction,Wind speed (m/s),Latitude,Longitude',
  '101,1.1,2026-03-02T10:00:00Z,270,4.2,57.1001,-2.1001',
  '102,4.0,2026-03-02T10:05:00Z,265,3.9,57.1002,-2.1002',
].join('\n');

test('the attribution settings are offered, refused with a reason, set, changed, logged and saved', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Methane', 'Attribution settings…');
  const dialog = page.getByTestId('tw-attribution-dialog');
  // A project without settings is offered the usual ones.
  await expect(dialog.getByTestId('tw-attribution-unset')).toBeVisible();
  await expect(dialog.getByTestId('tw-attribution-radius')).toHaveValue('200');
  await expect(dialog.getByTestId('tw-attribution-near')).toHaveValue('50');
  await expect(dialog.getByTestId('tw-attribution-wind-tolerance')).toHaveValue('45');

  // A near distance beyond the radius: the engine says why, and nothing is recorded.
  await dialog.getByTestId('tw-attribution-radius').fill('150');
  await dialog.getByTestId('tw-attribution-near').fill('300');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Pads are close together');
  await expect(dialog.getByRole('alert')).toContainText(
    'The attribution settings are not valid: the near distance is greater than the radius.',
  );
  // What cannot be read as a number is sent as typed, so the engine says what is wrong with it.
  await dialog.getByTestId('tw-attribution-near').fill('thirty');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Pads are close together');
  await expect(dialog.getByRole('alert')).toContainText(
    'The attribution settings are not valid: the near distance is not a distance in metres from 0 to 50000.',
  );
  await dialog.getByTestId('tw-attribution-near').fill('30');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Pads are close together');
  await expect(dialog).toBeHidden();

  // The settings come back as set; the same settings cannot be applied again.
  await app.menu('Methane', 'Attribution settings…');
  await expect(dialog.getByTestId('tw-attribution-unset')).toHaveCount(0);
  await expect(dialog.getByTestId('tw-attribution-radius')).toHaveValue('150');
  await expect(dialog.getByTestId('tw-attribution-near')).toHaveValue('30');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-attribution-wind-tolerance').fill('30');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Steady winds on the survey day');
  await expect(dialog).toBeHidden();

  // Measurements may name the column of the directions the wind blew from: only numbers with no
  // unit fit, and the dialog finds the column named for it.
  await app.importText('survey.csv', SURVEY);
  const roleDialog = page.getByTestId('tw-methane-role-dialog');
  await app.menu('Methane', 'Dataset role…');
  await roleDialog.getByTestId('tw-methane-role-kind').selectOption('inventory');
  await expect(roleDialog.getByTestId('tw-methane-role-wind')).toHaveCount(0);
  await roleDialog.getByTestId('tw-methane-role-kind').selectOption('measurements');
  const wind = await app.columnId('Wind direction');
  await expect(roleDialog.getByTestId('tw-methane-role-wind')).toHaveValue(wind);
  await expect(roleDialog.getByTestId('tw-methane-role-wind').locator('option')).toHaveText([
    'None',
    'Tag',
    'Wind direction',
    'Latitude',
    'Longitude',
  ]);
  await roleDialog.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await roleDialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey with the wind logged');
  await expect(roleDialog).toBeHidden();
  await app.menu('Methane', 'Dataset role…');
  await expect(roleDialog.getByTestId('tw-methane-role-wind')).toHaveValue(wind);
  await roleDialog.getByTestId('tw-methane-role-wind').selectOption('');
  await roleDialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The wind log is unreliable');
  await expect(roleDialog).toBeHidden();

  // The log names the radius first set, then the settings the change altered, and the role's wind column.
  await page.getByRole('tab', { name: 'Log' }).click();
  const entries = page.locator('tr[data-action="project.attribution"]');
  await expect(entries).toHaveCount(2);
  await expect(entries.filter({ hasText: 'Pads are close together' })).toContainText('within 150 m');
  await expect(entries.filter({ hasText: 'Steady winds on the survey day' })).toContainText('wind tolerance');
  await expect(
    page.locator('tr[data-action="dataset.methane"]').filter({ hasText: 'The wind log is unreliable' }),
  ).toContainText('Measurements: wind direction column');

  // The settings are saved with the project and come back when it is opened.
  const { path } = await app.saveProject();
  await app.openProject(path);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await app.menu('Methane', 'Attribution settings…');
  await expect(dialog.getByTestId('tw-attribution-radius')).toHaveValue('150');
  await expect(dialog.getByTestId('tw-attribution-near')).toHaveValue('30');
  await expect(dialog.getByTestId('tw-attribution-wind-tolerance')).toHaveValue('30');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
});
