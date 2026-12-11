/**
 * Methane › Reconcile (FR-MET-04 to FR-MET-07, FR-MET-13, SAD decision D-36), in both editions: the
 * view asks for the settings first; then the inventory beside the site-level measurements, site by
 * site, each value with its 95% range; a non-detect counted at half its threshold and a site's
 * operating share applied; the gap chart, its sites ranked by gap and read out from the keyboard or
 * the pointer (FR-MET-08); a site's rows, picked in the table or the chart, each opening in its
 * dataset (FR-MET-08); the measured rate under the other assumptions; what was made of each
 * dataset's rows; and a change to the project marked until the reconciliation is run again.
 *
 * Every value below is worked out by hand from the rows; the ranges come from the draws, which the
 * engine tests and the parity test check, so here they are only checked to be shown.
 */
import type { Locator } from '@playwright/test';
import { expect, test } from './fixtures';

// North's two sources add to 3 kg/h. East is not measured.
const INVENTORY = [
  'Site,Source,Emission rate (kg/h)',
  'North,K-101 seal,2.0',
  'North,Tank T-1,1.0',
  'South,W7 pneumatic,0.5',
  'East,Flare,4.0',
  'Central,Vent,0.2',
].join('\n');

// Aerial LiDAR names sources and detects from 3 kg/h. North was flown on two days: 4.5 + 2 kg/h on
// the first, and K-101 seal not detected on the second, which counts as 1.5 kg/h, so the mean of
// the two visits is 4 kg/h. West is not in the inventory. The last two rows are left out: one is
// before the period and one names no site.
const SURVEY = [
  'Site,Source,Rate (kg/h),Detected at',
  'North,K-101 seal,4.5,2026-03-02T10:00:00Z',
  'North,Tank T-1,2.0,2026-03-02T10:05:00Z',
  'North,K-101 seal,,2026-06-10T09:00:00Z',
  'South,W7 pneumatic,0.6,2026-03-02T11:00:00Z',
  'Central,Vent,20,2026-03-02T11:30:00Z',
  'West,Compressor,5.0,2026-03-02T12:00:00Z',
  'North,K-101 seal,1.0,2025-12-30T10:00:00Z',
  ',Tank T-9,2.0,2026-03-02T10:30:00Z',
].join('\n');

// North operated 3,504 of 2026's 8,760 hours: 40% of the period, so its measured rate is 1.6 kg/h.
const OPERATIONS = ['Site,Operating hours (h)', 'North,3504'].join('\n');

/** A value and its range, as a cell of the sites' table shows them. */
const ESTIMATE = (value: string) => new RegExp(`^${value.replace('.', '\\.')}\\s+[\\d.,-]+ to [\\d.,-]+$`);

async function expectRow(row: Locator, cells: (string | RegExp)[]): Promise<void> {
  const tds = row.locator('td');
  for (const [k, text] of cells.entries()) await expect(tds.nth(k)).toHaveText(text, { useInnerText: true });
}

test('the inventory beside the measurements, site by site with 95% ranges, the other assumptions, the rows read, and a change marked', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  await app.importText('inventory.csv', INVENTORY);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('inventory');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Operator inventory for 2026');
  await expect(role).toBeHidden();
  await app.importText('survey.csv', SURVEY);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey of 2026');
  await expect(role).toBeHidden();
  await app.importText('operations.csv', OPERATIONS);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('operations');
  await expect(role.getByTestId('tw-methane-role-hours')).toHaveValue(await app.columnId('Operating hours'));
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Operating hours from the historian');
  await expect(role).toBeHidden();

  // Without settings the view says what to set, and cannot reconcile.
  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await expect(view.locator('.tw-empty')).toContainText('Set the period');
  await expect(view.getByTestId('tw-reconcile-run')).toBeDisabled();
  await view.getByTestId('tw-reconcile-settings').click();
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill('2026-01-01');
  await settings.getByTestId('tw-reconciliation-to').fill('2026-12-31');
  await settings.getByTestId('tw-reconciliation-iterations').fill('2000');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Calendar year 2026');
  await expect(settings).toBeHidden();
  await expect(view).toContainText('2026-01-01 to 2026-12-31, 2,000 draws, seed 1; nothing is recorded');
  await view.getByTestId('tw-reconcile-run').click();
  await expect(page.getByTestId('tw-announcer')).toHaveText(/: finished\.$/);

  // The sites in order of their names: three compared, one only in the inventory, one only measured.
  const sites = view.getByTestId('tw-reconcile-sites').locator('tbody tr');
  await expect(sites).toHaveCount(5);
  await expect(sites.locator('th')).toHaveText(['Central', 'East', 'North', 'South', 'West']);
  await expect(sites.nth(0)).toHaveAttribute('data-status', 'compared');
  await expect(sites.nth(1)).toHaveAttribute('data-status', 'not-measured');
  await expect(sites.nth(4)).toHaveAttribute('data-status', 'not-in-inventory');
  // Central's 20 kg/h is far above the 0.2 kg/h of its inventory, whatever the draws.
  await expectRow(sites.nth(0), [
    'Compared',
    ESTIMATE('0.2'),
    ESTIMATE('20'),
    ESTIMATE('19.8'),
    ESTIMATE('100'),
    'Measured higher',
    '1',
    '1',
    '',
    '',
  ]);
  await expectRow(sites.nth(1), ['Not measured', ESTIMATE('4'), '—', '—', '—', '', '0', '0', '', '']);
  // North: the mean of 6.5 and 1.5 kg/h, times 40%, against 3 kg/h.
  await expectRow(sites.nth(2), ['Compared', ESTIMATE('3'), ESTIMATE('1.6'), ESTIMATE('-1.4'), ESTIMATE('0.533')]);
  // Whether North's gap agrees depends on the draws: 6.5 kg/h on one visit, under 3 on the other.
  await expect(sites.nth(2).locator('td').nth(5)).toHaveText(/^(Agree within the range|Measured lower)$/);
  await expect(sites.nth(2).locator('td').nth(6)).toHaveText('2');
  await expect(sites.nth(2).locator('td').nth(7)).toHaveText('3 (1 non-detect)');
  await expect(sites.nth(2).locator('td').nth(8)).toHaveText('3,504 h (40%)');
  // South's single visit of 0.6 kg/h, with LiDAR's ±87%, cannot be told from its 0.5 kg/h.
  await expectRow(sites.nth(3), [
    'Compared',
    ESTIMATE('0.5'),
    ESTIMATE('0.6'),
    ESTIMATE('0.1'),
    ESTIMATE('1.2'),
    'Agree within the range',
  ]);
  await expectRow(sites.nth(4), ['Not in the inventory', '—', ESTIMATE('5'), '—', '—', '', '1', '1', '', '']);

  // The totals add the compared sites only.
  const summary = view.getByTestId('tw-reconcile-summary');
  await expect(summary.locator('p').first()).toHaveText(
    /^3 sites compared: inventory 3\.7 kg\/h \([\d.,]+ to [\d.,]+\), measured 22\.2 kg\/h \([\d.,]+ to [\d.,]+\), gap 18\.5 kg\/h \([\d.,-]+ to [\d.,]+\)\. Measured higher$/,
  );
  await expect(summary).toContainText('Each range holds 95% of 2,000 draws.');

  // The gap chart ranks the compared sites by gap, the one measured most above its inventory first;
  // Up and Down, Home and End, or the pointer read a site's values out.
  const chart = view.getByTestId('tw-reconcile-chart');
  const bars = chart.locator('.tw-gapchart-row');
  await expect(bars).toHaveCount(3);
  await expect(bars.locator('.tw-gapchart-site')).toHaveText(['Central', 'South', 'North']);
  await expect(bars.nth(0)).toHaveAttribute('data-agreement', 'higher');
  await expect(bars.nth(1)).toHaveAttribute('data-agreement', 'agree');
  await expect(chart.locator('.tw-gapchart-legend li')).toHaveCount(4);
  const readout = chart.getByTestId('tw-reconcile-readout');
  await expect(readout).toHaveText(
    'Point at a site, or move to one with Up and Down, to read its values; click it, or press Enter, for its rows.',
  );
  await chart.getByRole('group').focus();
  await page.keyboard.press('ArrowDown');
  await expect(bars.nth(0)).toHaveAttribute('data-active', '');
  await expect(readout).toHaveText(
    /^Central: inventory 0\.2 kg\/h \([\d.,]+ to [\d.,]+\), measured 20 kg\/h \([\d.,]+ to [\d.,]+\), gap 19\.8 kg\/h \([\d.,-]+ to [\d.,]+\)\. Measured higher\.$/,
  );
  await page.keyboard.press('ArrowUp');
  await expect(readout).toHaveText(/^Central: /);
  await page.keyboard.press('End');
  await expect(bars.nth(2)).toHaveAttribute('data-active', '');
  await expect(bars.nth(0)).not.toHaveAttribute('data-active');
  await expect(readout).toHaveText(
    /^North: inventory 3 kg\/h \(.+\), measured 1\.6 kg\/h \(.+\), gap -1\.4 kg\/h \(.+\)\. /,
  );
  await page.keyboard.press('ArrowUp');
  await expect(readout).toHaveText(
    /^South: inventory 0\.5 kg\/h \(.+\), measured 0\.6 kg\/h \(.+\), gap 0\.1 kg\/h \(.+\)\. Agree within the range\.$/,
  );
  await page.keyboard.press('Home');
  await expect(readout).toHaveText(/^Central: /);
  await bars.nth(2).hover();
  await expect(readout).toHaveText(/^North: /);

  // North's measured rate with its non-detect at zero and at the threshold, and had it operated all
  // the period; the total adds the other sites as reconciled.
  const sensitivity = view.getByTestId('tw-reconcile-sensitivity').locator('tbody tr');
  await expect(sensitivity).toHaveCount(4);
  await expect(sensitivity.nth(1)).toHaveAttribute('data-site', 'North');
  await expect(sensitivity.nth(1).locator('td')).toHaveText(['1.6', '1.3', '1.9', '4']);
  await expect(sensitivity.nth(2).locator('td')).toHaveText(['0.6', '0.6', '0.6', '']);
  await expect(sensitivity.nth(3).locator('th')).toHaveText('Total of the compared sites');
  await expect(sensitivity.nth(3).locator('td')).toHaveText(['22.2', '21.9', '22.5', '24.6']);

  // What was made of each dataset's rows.
  const datasets = view.getByTestId('tw-reconcile-datasets').locator('tbody tr');
  await expect(datasets.locator('th')).toHaveText(['inventory', 'survey', 'operations']);
  await expect(datasets.nth(0).locator('td')).toHaveText([
    'Inventory of emission sources',
    'Inventory',
    '5',
    '5',
    '',
    'no uncertainty stated, so the settings’ one: 5 rows',
  ]);
  await expect(datasets.nth(1).locator('td')).toHaveText([
    'Measurements',
    'Site-level measurements',
    '8',
    '6',
    'no site: 1 row; outside the period: 1 row',
    '',
  ]);
  await expect(datasets.nth(2).locator('td')).toHaveText(['Operating data', 'Operating hours', '1', '1', '', '']);

  // North's rows, from its name in the table: its sources, its visits and the rates each adds up,
  // its operating hours and the row left out. They take the focus.
  await sites.nth(2).getByRole('button', { name: 'Show the rows of North' }).click();
  const detail = view.getByTestId('tw-reconcile-site');
  await expect(detail).toHaveAttribute('data-site', 'North');
  await expect(detail.getByRole('heading', { name: 'Rows of North' })).toBeFocused();
  const sources = detail.getByTestId('tw-reconcile-site-sources').locator('tbody tr');
  await expect(sources.locator('th')).toHaveText(['K-101 seal', 'Tank T-1']);
  const assumed = 'no uncertainty stated, so the settings’ one';
  await expect(sources.nth(0).locator('td')).toHaveText(['inventory', '1', '2', '30', assumed]);
  await expect(sources.nth(1).locator('td')).toHaveText(['inventory', '2', '1', '30', assumed]);
  // The first visit adds up its two sources; the second's non-detect counts as half of 3 kg/h.
  const visits = detail.getByTestId('tw-reconcile-site-visits').locator('tbody tr');
  await expect(visits.locator('th')).toHaveText(['2026-03-02', '2026-06-10']);
  await expectRow(visits.nth(0), ['survey', 'Aerial gas-mapping LiDAR', '6.5', '2']);
  await expect(visits.nth(0).locator('li > span:first-child')).toHaveText(['K-101 seal: 4.5 kg/h', 'Tank T-1: 2 kg/h']);
  await expect(visits.nth(0).getByRole('button')).toHaveText(['1', '2']);
  await expectRow(visits.nth(1), ['survey', 'Aerial gas-mapping LiDAR', '1.5', '1 (1 non-detect)']);
  await expect(visits.nth(1).locator('li > span:first-child')).toHaveText(['K-101 seal: 1.5 kg/h, 1 non-detect']);
  await expect(detail.getByTestId('tw-reconcile-site-detections')).toHaveCount(0);
  const operating = detail.getByTestId('tw-reconcile-site-operations').locator('tbody tr');
  await expect(operating.locator('th')).toHaveText(['operations']);
  await expect(operating.locator('td')).toHaveText(['3,504', '1', '1']);
  const leftOut = detail.getByTestId('tw-reconcile-site-skipped').locator('tbody tr');
  await expect(leftOut.locator('th')).toHaveText(['survey']);
  await expect(leftOut.locator('td')).toHaveText(['outside the period', '1', '7']);
  // A row opens in its dataset, at the cell that left it out; the site's rows stay on show.
  await leftOut.getByRole('button', { name: 'Go to row 7 of survey' }).click();
  await expect(page.getByRole('tab', { name: 'survey', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId(`tw-cell-6-${await app.columnId('Detected at')}`)).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('tab', { name: 'Reconciliation', exact: true }).click();
  await expect(detail).toHaveAttribute('data-site', 'North');
  // Close gives the focus back to the site's name.
  await detail.getByTestId('tw-reconcile-site-close').click();
  await expect(detail).toHaveCount(0);
  await expect(sites.nth(2).getByRole('button')).toBeFocused();
  // In the chart, Enter shows the rows of the site read out, and a click those of the site clicked.
  await chart.getByRole('group').focus();
  await page.keyboard.press('Home');
  await page.keyboard.press('Enter');
  await expect(detail).toHaveAttribute('data-site', 'Central');
  await expect(bars.nth(0)).toHaveAttribute('data-picked', '');
  await expect(detail.getByTestId('tw-reconcile-site-visits').locator('li > span:first-child')).toHaveText([
    'Vent: 20 kg/h',
  ]);
  await bars.nth(1).click();
  await expect(detail).toHaveAttribute('data-site', 'South');
  await expect(sites.nth(3).getByRole('button')).toHaveAttribute('aria-current', 'true');
  await sites.nth(2).getByRole('button').click();
  await expect(detail).toHaveAttribute('data-site', 'North');

  // A change to the project is marked until the reconciliation is run again, which includes it.
  await page.getByRole('tab', { name: 'inventory', exact: true }).click();
  await app.editCell(0, 'Emission rate', '2.5', 'Seal replaced in January');
  await page.getByRole('tab', { name: 'Reconciliation', exact: true }).click();
  await expect(view.getByTestId('tw-reconcile-stale')).toBeVisible();
  await expectRow(sites.nth(2), ['Compared', ESTIMATE('3')]);
  // The site's rows are read as they are now, and say so.
  await expect(detail).toContainText('The project has changed since this reconciliation');
  await expect(sources.nth(0).locator('td').nth(2)).toHaveText('2.5');
  await view.getByTestId('tw-reconcile-run').click();
  await expect(view.getByTestId('tw-reconcile-stale')).toHaveCount(0);
  await expectRow(sites.nth(2), ['Compared', ESTIMATE('3.5'), ESTIMATE('1.6'), ESTIMATE('-1.9')]);
  await chart.getByRole('group').focus();
  await page.keyboard.press('End');
  await expect(readout).toHaveText(/^North: inventory 3\.5 kg\/h \(.+\), measured 1\.6 kg\/h \(.+\), gap -1\.9 kg\/h /);

  // Reconciling records nothing: the log holds the roles, the settings and the edit only.
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action^="dataset.methane"]')).toHaveCount(3);
  await expect(page.locator('tr[data-action="project.reconciliation"]')).toHaveCount(1);
});
