/**
 * Methane dataset roles and the sites and sources they name (FR-MET-02, SAD decision D-35), in both
 * editions: each role given from Methane › Dataset role… with a reason, a refusal shown with the
 * engine's words, the hierarchy and its conflicts in Methane › Sites and sources, a conflict's row
 * opened in the grid, an edit there changing the hierarchy at once, the log, and saving.
 */
import { writeFileSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';
import { chooseFile, expect, test } from './fixtures';

const INVENTORY = [
  'Site,Asset,Source,Emission rate (kg/h)',
  'North,Compressor 1,K-101 seal,0.8',
  'North,Compressor 1,K-101 vent,1.2',
  'North,Separator,V-201 PRV,0.3',
  'North,,Tank T-1,2.5',
  'South,Wellpad 7,W7 pneumatic,0.4',
  ',Wellpad 9,W9 pneumatic,0.4',
  'South,Wellpad 7,,0.1',
  'south,Wellpad 8,W8 tank,1.9',
  'North,Separator,K-101 vent,0.2',
].join('\n');

const LOCATIONS = [
  'Site,Asset,Source,Latitude,Longitude',
  'North,Compressor 1,K-101 seal,57.1001,-2.1001',
  'North,Compressor 1,K-101 vent,57.1002,-2.1002',
  'North,Separator,,57.1003,-2.1003',
  'East,,,57.2001,-2.2001',
  'South,Wellpad 7,W7 pneumatic,57.3001,-2.3001',
].join('\n');

const SURVEY = [
  'Site,Source,Tag,Rate (kg/h),Detected at',
  'North,K-101 seal,101,1.1,2026-03-02T10:00:00Z',
  'North,Flare stack,102,4.0,2026-03-02T10:05:00Z',
  ',,103,0.9,2026-03-02T10:10:00Z',
  ',Tank T-1,104,2.2,2026-03-02T10:15:00Z',
  'West,,105,3.3,2026-03-02T10:20:00Z',
].join('\n');

async function importText(page: Page, testInfo: TestInfo, name: string, text: string): Promise<void> {
  const path = testInfo.outputPath(name);
  writeFileSync(path, `${text}\n`);
  await chooseFile(page, 'Control+i', path);
  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('tab', { name: name.replace('.csv', ''), exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
}

test('roles given with a reason, the sites and sources they name, conflicts opened in the grid, an edit seen at once, and saving', async ({
  app,
  page,
}, testInfo) => {
  await app.open();
  const dialog = page.getByTestId('tw-methane-role-dialog');

  // An inventory: the dialog finds the columns named for sites, assets and sources.
  await importText(page, testInfo, 'inventory.csv', INVENTORY);
  const [site, asset, source] = [await app.columnId('Site'), await app.columnId('Asset'), await app.columnId('Source')];
  await app.menu('Methane', 'Dataset role…');
  await expect(dialog.getByTestId('tw-methane-role-kind')).toHaveValue('');
  await expect(dialog.getByTestId('tw-methane-role-site')).toBeDisabled();
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-methane-role-kind').selectOption('inventory');
  await expect(dialog.getByTestId('tw-methane-role-site')).toHaveValue(site);
  await expect(dialog.getByTestId('tw-methane-role-asset')).toHaveValue(asset);
  await expect(dialog.getByTestId('tw-methane-role-source')).toHaveValue(source);
  // Only text and whole-number columns can name a site.
  await expect(dialog.getByTestId('tw-methane-role-site').locator('option')).toHaveText([
    'None',
    'Site',
    'Asset',
    'Source',
  ]);
  // The rate is the column in a mass rate unit; an uncertainty needs a rate; an inventory has no time.
  const rate = await app.columnId('Emission rate');
  await expect(dialog.getByTestId('tw-methane-role-rate')).toHaveValue(rate);
  await expect(dialog.getByTestId('tw-methane-role-rate').locator('option')).toHaveText(['None', 'Emission rate']);
  await expect(dialog.getByTestId('tw-methane-role-uncertainty')).toBeEnabled();
  await expect(dialog.getByTestId('tw-methane-role-time')).toHaveCount(0);
  await expect(dialog.getByTestId('tw-methane-role-hours')).toHaveCount(0);
  await dialog.getByTestId('tw-methane-role-rate').selectOption('');
  await expect(dialog.getByTestId('tw-methane-role-uncertainty')).toBeDisabled();
  await dialog.getByTestId('tw-methane-role-rate').selectOption(rate);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Per the operator inventory');
  await expect(dialog).toBeHidden();

  await importText(page, testInfo, 'locations.csv', LOCATIONS);
  await app.menu('Methane', 'Dataset role…');
  await dialog.getByTestId('tw-methane-role-kind').selectOption('locations');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Locations from the GIS team');
  await expect(dialog).toBeHidden();

  // Measurements need the technology they come from: the engine says so, in its words.
  await importText(page, testInfo, 'survey.csv', SURVEY);
  await app.menu('Methane', 'Dataset role…');
  await dialog.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await expect(dialog.getByTestId('tw-methane-role-asset')).toHaveValue('');
  await expect(dialog.getByTestId('tw-methane-role-rate')).toHaveValue(await app.columnId('Rate'));
  await expect(dialog.getByTestId('tw-methane-role-time')).toHaveValue(await app.columnId('Detected at'));
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey of March 2026');
  await expect(dialog.getByRole('alert')).toContainText('Measurements need the technology they come from.');
  await expect(dialog.getByRole('alert')).toContainText("Choose a technology of the project's library.");
  await dialog.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey of March 2026');
  await expect(dialog).toBeHidden();

  // The sites, assets and sources the three name, and where they disagree.
  await app.menu('Methane', 'Sites and sources');
  const view = page.getByTestId('tw-hierarchy-view');
  await expect(view.getByTestId('tw-hierarchy-summary')).toHaveText(
    '5 sites, 4 assets and 7 sources, from 3 datasets with a methane role. 10 conflicts.',
  );
  const roles = view.getByTestId('tw-hierarchy-datasets');
  await expect(roles.locator('tbody tr')).toHaveCount(3);
  await expect(roles.locator('tbody tr').nth(0)).toHaveAttribute('data-role', 'inventory');
  await expect(roles.locator('tbody tr').nth(2)).toContainText('Aerial gas-mapping LiDAR');
  await expect(roles.locator('tbody tr').nth(2)).toContainText('Site');
  const conflicts = view.getByTestId('tw-hierarchy-conflicts').locator(':scope > li');
  await expect(conflicts).toHaveCount(10);
  const first = view.getByTestId('tw-hierarchy-conflict-0');
  await expect(first.locator(':scope > span')).toHaveText('Rows name no site');
  await expect(first).toContainText('inventory: 1 row');
  await expect(first).toContainText('survey: 1 row');
  await expect(view.getByTestId('tw-hierarchy-conflict-2').locator(':scope > span')).toHaveText(
    'Source K-101 vent at site North is under 2 assets: Compressor 1, Separator',
  );
  await expect(view.getByTestId('tw-hierarchy-conflict-3').locator(':scope > span')).toHaveText(
    'Sites South, south differ only in letter case or spacing',
  );
  await expect(view.getByTestId('tw-hierarchy-conflict-9').locator(':scope > span')).toHaveText(
    'Source V-201 PRV at site North has no location',
  );

  // The tree: a site opened shows its assets, their sources and the sources at the site itself.
  const tree = view.getByTestId('tw-hierarchy-tree');
  await expect(tree.locator('[data-site]')).toHaveCount(5);
  const north = tree.locator('[data-site="North"]');
  await expect(north.locator('summary')).toContainText('2 assets, 5 sources');
  await expect(north.locator('summary')).toContainText('inventory (5 rows), locations (3 rows), survey (2 rows)');
  await north.locator('summary').click();
  await expect(north.locator('[data-asset="Compressor 1"] [data-source="K-101 seal"]')).toContainText(
    'inventory (1 row), locations (1 row), survey (1 row)',
  );
  await expect(north.locator(':scope > ul > [data-source]')).toHaveText([
    /^Source Flare stack/,
    /^Source K-101 vent/,
    /^Source Tank T-1/,
  ]);

  // A conflict's row opens in the grid, on the column the role names; the edit made there shows
  // in the hierarchy at once.
  await first.getByRole('button', { name: 'Go to row 6 of inventory' }).click();
  await expect(page.getByRole('tab', { name: 'inventory', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId(`tw-cell-5-${site}`)).toHaveAttribute('aria-selected', 'true');
  await app.editCell(5, 'Site', 'South', 'The field sheet names the site');
  await page.getByRole('tab', { name: 'Sites and sources', exact: true }).click();
  await expect(view.getByTestId('tw-hierarchy-summary')).toHaveText(
    '5 sites, 5 assets and 8 sources, from 3 datasets with a methane role. 12 conflicts.',
  );
  await expect(first).not.toContainText('inventory');
  await expect(first).toContainText('survey: 1 row');

  // The log names each role given; the Properties panel shows the dataset's.
  await page.getByRole('tab', { name: 'Log' }).click();
  const entries = page.locator('tr[data-action="dataset.methane"]');
  await expect(entries).toHaveCount(3);
  await expect(entries.filter({ hasText: 'Per the operator inventory' })).toContainText(
    'no methane role → Inventory of emission sources',
  );
  await expect(entries.filter({ hasText: 'Aerial survey of March 2026' })).toContainText(
    'no methane role → Measurements',
  );
  await page
    .getByRole('tree', { name: 'Project' })
    .getByRole('treeitem')
    .filter({ has: page.locator('.tw-tree-label', { hasText: /^locations$/ }) })
    .click();
  await expect(page.getByTestId('tw-properties')).toContainText('Locations of sites, assets and sources');

  // The roles are saved with the project, and the hierarchy comes back the same.
  const { path } = await app.saveProject();
  await app.openProject(path);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await app.menu('Methane', 'Sites and sources');
  await expect(view.getByTestId('tw-hierarchy-summary')).toHaveText(
    '5 sites, 5 assets and 8 sources, from 3 datasets with a methane role. 12 conflicts.',
  );
});
