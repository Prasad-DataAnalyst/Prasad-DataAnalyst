import { expect, test } from './fixtures';

test('a dataset placed at a site and an asset from Data › Site and asset…, the project tree grouped by them', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const tree = page.getByRole('tree', { name: 'Project' });
  const item = (label: string) =>
    tree.getByRole('treeitem').filter({ has: page.locator('.tw-tree-label', { hasText: new RegExp(`^${label}$`) }) });
  const dataset = item('csv_well_daily_golden');
  await expect(dataset).toHaveAttribute('aria-level', '2');

  // Nothing to apply until the place changes.
  await app.menu('Data', 'Site and asset…');
  const dialog = page.getByTestId('tw-place-dialog');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-place-site').fill('North Field');
  await dialog.getByTestId('tw-place-asset').fill('Well NF-7');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Metered at the wellhead');
  await expect(dialog).toBeHidden();

  // The site, its asset, then the dataset, each a level deeper.
  await expect(item('North Field')).toHaveAttribute('aria-level', '2');
  await expect(item('North Field')).toContainText('Site, 1 dataset');
  await expect(item('Well NF-7')).toHaveAttribute('aria-level', '3');
  await expect(item('Well NF-7')).toContainText('Asset, 1 dataset');
  await expect(dataset).toHaveAttribute('aria-level', '4');
  await dataset.click();
  await expect(page.getByTestId('tw-properties')).toContainText('Well NF-7 at North Field');

  // The keyboard walks up from the dataset to its asset and its site, closing each, and back down.
  await dataset.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(item('Well NF-7')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(item('Well NF-7')).toHaveAttribute('aria-expanded', 'false');
  await expect(dataset).toBeHidden();
  await page.keyboard.press('ArrowLeft');
  await expect(item('North Field')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(item('North Field')).toHaveAttribute('aria-expanded', 'false');
  await expect(item('Well NF-7')).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await expect(item('Well NF-7')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(dataset).toBeVisible();

  // An asset without a site is refused, with the engine's reason.
  await app.menu('Data', 'Site and asset…');
  await expect(dialog.getByTestId('tw-place-site')).toHaveValue('North Field');
  await dialog.getByTestId('tw-place-site').fill('');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('No field at all');
  await expect(dialog.getByText('An asset is named, but no site: an asset is always at a site.')).toBeVisible();

  // At no site, the dataset is back under Datasets.
  await dialog.getByTestId('tw-place-asset').fill('');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Not one field');
  await expect(dialog).toBeHidden();
  await expect(item('North Field')).toHaveCount(0);
  await expect(dataset).toHaveAttribute('aria-level', '2');
});
