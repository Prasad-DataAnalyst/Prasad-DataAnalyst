import { expect, test } from './fixtures';

test('the technology library starts with its cited values; each change asks for a reason, shows in the list and the log, and is saved', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Methane', 'Technology library…');
  const dialog = page.getByTestId('tw-technology-dialog');
  await expect(dialog.getByTestId('tw-technology-library-version')).toHaveText(
    /^Built-in library 2026\.1, SHA-256 [0-9a-f]{64}$/,
  );
  const lidar = dialog.getByTestId('tw-technology-row-aerial-lidar');
  await expect(lidar).toContainText('Aerial gas-mapping LiDAR');
  await expect(lidar).toContainText('1–3 kg/h');
  await expect(lidar).toContainText('±87%');
  await expect(lidar).toContainText('Library value');
  // A satellite imager is not a site-level measurement unless it is set so (FR-MET-13).
  await expect(dialog.getByTestId('tw-technology-row-satellite-point-source').locator('td').nth(5)).toHaveText('no');

  // Change the LiDAR detection threshold.
  await dialog.getByTestId('tw-technology-choice').selectOption('aerial-lidar');
  await dialog.getByTestId('tw-technology-high').fill('2');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Provider tested performance, 2025 campaign');
  await expect(dialog.getByTestId('tw-technology-status')).toHaveText('Technology Aerial gas-mapping LiDAR changed.');
  await expect(lidar).toContainText('1–2 kg/h');
  await expect(lidar).toContainText('Changed');

  // A new technology that states a threshold must name a reference for it.
  await dialog.getByTestId('tw-technology-choice').selectOption('#new');
  await dialog.getByTestId('tw-technology-id').fill('drone-tdlas');
  await dialog.getByTestId('tw-technology-name').fill('Drone, laser absorption');
  await dialog.getByTestId('tw-technology-platform').selectOption('drone');
  await dialog.getByTestId('tw-technology-coverage').selectOption('snapshot');
  await dialog.getByTestId('tw-technology-scale').selectOption('source');
  await dialog.getByTestId('tw-technology-low').fill('0.1');
  await dialog.getByTestId('tw-technology-high').fill('0.5');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Drone survey contractor');
  await expect(dialog.getByRole('alert')).toContainText(
    'The technology is not valid: the technology states a detection threshold or a quantification uncertainty but names no reference for it.',
  );
  await dialog.getByTestId('tw-technology-references').fill('Contractor test report 2025-07');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Drone survey contractor');
  await expect(dialog.getByTestId('tw-technology-row-drone-tdlas')).toContainText('Added');
  await expect(dialog.getByTestId('tw-technology-row-drone-tdlas')).toContainText('0.1–0.5 kg/h');

  // Remove a built-in technology, then put it back where the library has it.
  await dialog.getByTestId('tw-technology-choice').selectOption('satellite-multispectral');
  await dialog.getByTestId('tw-technology-remove').click();
  await app.giveReason('Not used on this asset');
  await expect(dialog.getByTestId('tw-technology-row-satellite-multispectral')).toHaveCount(0);
  await dialog.getByTestId('tw-technology-put-back-satellite-multispectral').click();
  await app.giveReason('Needed for the regional screening');
  await expect(dialog.getByTestId('tw-technology-row-satellite-multispectral')).toContainText('Library value');
  const ids = await dialog
    .locator('tbody tr')
    .evaluateAll((rows) => rows.map((r) => r.getAttribute('data-testid')?.replace('tw-technology-row-', '')));
  expect(ids).toEqual([
    'continuous-point-sensors',
    'aerial-lidar',
    'satellite-point-source',
    'satellite-multispectral',
    'drone-tdlas',
  ]);
  await dialog.getByTestId('tw-dialog-cancel').click();
  await expect(dialog).toBeHidden();

  // The log names each change.
  await page.getByRole('tab', { name: 'Log' }).click();
  const entries = page.locator('tr[data-action="project.technology"]');
  await expect(entries).toHaveCount(4);
  await expect(entries.filter({ hasText: 'aerial-lidar' })).toContainText('detection threshold');
  await expect(entries.filter({ hasText: 'drone-tdlas' })).toContainText('added');
  await expect(entries.filter({ hasText: 'Not used on this asset' })).toContainText('removed');

  // The library is saved with the project and comes back when it is opened.
  const { path } = await app.saveProject();
  await app.openProject(path);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await app.menu('Methane', 'Technology library…');
  await expect(dialog.getByTestId('tw-technology-row-aerial-lidar')).toContainText('1–2 kg/h');
  await expect(dialog.getByTestId('tw-technology-row-drone-tdlas')).toContainText('Added');
});
