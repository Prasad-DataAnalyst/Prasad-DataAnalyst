/**
 * Methane › Reconcile (FR-MET-04 to FR-MET-07, FR-MET-13, SAD decision D-36), in both editions: the
 * view asks for the settings first; then the inventory beside the site-level measurements, site by
 * site, each value with its 95% range; a non-detect counted at half its threshold and a site's
 * operating share applied; the gap chart, its sites ranked by gap and read out from the keyboard or
 * the pointer (FR-MET-08); a site's rows, picked in the table or the chart, each opening in its
 * dataset (FR-MET-08); the measured rate under the other assumptions; what was made of each
 * dataset's rows; and a change to the project marked until the reconciliation is run again. Then
 * the sites that call for an investigation, each investigation recorded, refused, changed and
 * removed, the sites and the totals after the adjustments, the log, and a saved project reopened
 * (FR-MET-09, decision D-37). The coverage rules of the built-in OGMP pack say where the sites fall
 * short of what OGMP 2.0 expects, a finding about a site showing its rows (FR-MET-11, decision D-39).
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

  // The coverage OGMP 2.0 expects (FR-MET-11, decision D-39), from the built-in pack's rules: three
  // of the four sites in the inventory measured is enough, but Central, measured far above its
  // inventory on a single visit, wants another. The finding shows Central's rows.
  const coverage = view.getByTestId('tw-reconcile-coverage');
  await expect(view.getByTestId('tw-reconcile-coverage-summary')).toHaveText(
    '1 coverage rule finds the sites short of what it expects.',
  );
  await expect(coverage).toContainText('The coverage rules come from the rule-packs tracewell.ogmp 0.1.0.');
  const rules = coverage.locator('.tw-coverage > li');
  await expect(rules.locator('.tw-coverage-head .tw-mono')).toHaveText([
    'TW-OGMP-001',
    'TW-OGMP-002',
    'TW-OGMP-003',
    'TW-OGMP-004',
  ]);
  await expect(rules.locator('.tw-sev')).toHaveText(['Warning', 'Note', 'Warning', 'Note']);
  await expect(rules.locator('.tw-coverage-head strong')).toHaveText([
    'Fewer sites measured than the sampling matrix starts at',
    'A gap outside its range, measured on few visits',
    'Non-detects that cannot test the inventory',
    'Detected by screening only',
  ]);
  for (const k of [0, 2, 3]) await expect(rules.nth(k).getByText('Nothing found.')).toBeVisible();
  await expect(rules.nth(1).locator('.tw-coverage-findings li')).toHaveText([
    "Central: the gap's 95% range does not include zero, and the site was measured on fewer than 2 visits in the period. Show the rows",
  ]);
  await expect(rules.nth(1)).toContainText(
    'OGMP 2.0 U&R guidance (2022), section 4: Level 5 reporting, and the sampling of populations. Rule TW-OGMP-002 0.1.0 of the pack tracewell.ogmp 0.1.0.',
  );
  await rules.nth(1).getByRole('button', { name: 'Show the rows of Central' }).click();
  await expect(view.getByTestId('tw-reconcile-site')).toHaveAttribute('data-site', 'Central');
  await expect(view.getByRole('heading', { name: 'Rows of Central' })).toBeFocused();
  await view.getByTestId('tw-reconcile-site-close').click();
  await expect(view.getByTestId('tw-reconcile-site')).toHaveCount(0);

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

// Central is measured at 20 kg/h against the 0.2 of its inventory, and West, at 5 kg/h, is not in
// it: both call for an investigation. North's 3.2 kg/h cannot be told from its 3, with LiDAR's ±87%
// and the inventory's ±30%, and East is not measured.
const INVENTORY_FOUND = [
  'Site,Source,Emission rate (kg/h)',
  'North,K-101 seal,2.0',
  'North,Tank T-1,1.0',
  'Central,Vent,0.2',
  'East,Flare,4.0',
].join('\n');

const SURVEY_FOUND = [
  'Site,Source,Rate (kg/h),Detected at',
  'North,K-101 seal,2.0,2026-03-02T10:00:00Z',
  'North,Tank T-1,1.2,2026-03-02T10:05:00Z',
  'Central,Vent,20,2026-03-02T11:30:00Z',
  'West,Compressor,5.0,2026-03-02T12:00:00Z',
].join('\n');

const VENT = 'A vent stack on the compressor building that the register lacks.';
const COMPRESSOR = 'A compressor installed in 2025, not yet in the register.';

test('each site that calls for an investigation, what was found and its adjustment, the sites and totals after it, logged and kept', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  await app.importText('inventory.csv', INVENTORY_FOUND);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('inventory');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Operator inventory for 2026');
  await expect(role).toBeHidden();
  await app.importText('survey.csv', SURVEY_FOUND);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey of 2026');
  await expect(role).toBeHidden();
  await app.menu('Methane', 'Reconciliation settings…');
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill('2026-01-01');
  await settings.getByTestId('tw-reconciliation-to').fill('2026-12-31');
  await settings.getByTestId('tw-reconciliation-iterations').fill('2000');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Calendar year 2026');
  await expect(settings).toBeHidden();
  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await view.getByTestId('tw-reconcile-run').click();
  await expect(page.getByTestId('tw-announcer')).toHaveText(/: finished\.$/);

  // Central and West call for an investigation, and none is recorded yet.
  const summary = view.getByTestId('tw-reconcile-investigations-summary');
  await expect(summary).toHaveText('2 sites call for an investigation. None is explained yet.');
  const lines = view.getByTestId('tw-reconcile-investigations').locator('tbody tr');
  await expect(lines.locator('th')).toHaveText(['Central', 'West']);
  await expectRow(lines.nth(0), ['measured higher', 'not investigated', ESTIMATE('19.8'), '', '—', '', '', 'Record…']);
  await expectRow(lines.nth(1), [
    'emitting, not in the inventory',
    'not investigated',
    '—',
    '',
    '—',
    '',
    '',
    'Record…',
  ]);
  // The totals add Central and North, the sites compared; nothing is adjusted yet.
  const totals = view.getByTestId('tw-reconcile-summary');
  await expect(totals.locator('p').first()).toHaveText(
    /^2 sites compared: inventory 3\.2 kg\/h \([\d.,]+ to [\d.,]+\), measured 23\.2 kg\/h \([\d.,]+ to [\d.,]+\), gap 20 kg\/h \([\d.,-]+ to [\d.,]+\)\. Measured higher$/,
  );
  await expect(view.getByTestId('tw-reconcile-adjusted')).toHaveCount(0);

  // Central: a vent stack the register lacks, adding the 19.8 kg/h measured above the inventory.
  // Nothing can be recorded before a cause is chosen.
  await lines.nth(0).getByRole('button', { name: 'Record the investigation of Central' }).click();
  const dialog = page.getByTestId('tw-investigation-dialog');
  await expect(dialog.getByRole('heading', { name: 'Investigation of Central' })).toBeVisible();
  await expect(dialog.getByTestId('tw-investigation-remove')).toHaveCount(0);
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-investigation-cause').selectOption('missing-source');
  await dialog.getByTestId('tw-investigation-explanation').fill(VENT);
  await dialog.getByTestId('tw-investigation-adjustment').fill('19.8');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Site visit of 2026-03-10');
  await expect(dialog).toBeHidden();
  // The investigation shows at once; its adjusted results wait for the next reconciliation.
  await expect(view.getByTestId('tw-reconcile-stale')).toBeVisible();
  await expect(summary).toHaveText('2 sites call for an investigation. 1 is explained.');
  await expectRow(lines.nth(0), [
    'measured higher',
    'A source the inventory lacks',
    ESTIMATE('19.8'),
    '+19.8 kg/h',
    '—',
    '',
    VENT,
    'Change…',
  ]);

  // West: a compressor the register lacks, at the survey's 5 kg/h with ±50%. An uncertainty of 0
  // is refused with the reason, and the dialog stays open to correct it.
  await lines.nth(1).getByRole('button', { name: 'Record the investigation of West' }).click();
  await dialog.getByTestId('tw-investigation-cause').selectOption('missing-source');
  await dialog.getByTestId('tw-investigation-explanation').fill(COMPRESSOR);
  await dialog.getByTestId('tw-investigation-adjustment').fill('5');
  await dialog.getByTestId('tw-investigation-uncertainty').fill('0');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Contractor survey of 2026-04-02');
  await expect(dialog.getByRole('alert')).toContainText(
    "The investigation is not valid: the adjustment's uncertainty is not a percentage greater than 0 and at most 1000.",
  );
  await dialog.getByTestId('tw-investigation-uncertainty').fill('50');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Contractor survey of 2026-04-02');
  await expect(dialog).toBeHidden();

  // Reconciled again, each site is shown after its adjustment: Central's 0.2 + 19.8 kg/h against
  // its 20, and West's 5 against its 5, each gap 0 and within its range.
  await view.getByTestId('tw-reconcile-run').click();
  await expect(view.getByTestId('tw-reconcile-stale')).toHaveCount(0);
  await expect(summary).toHaveText('2 sites call for an investigation. 2 are explained.');
  await expectRow(lines.nth(0), [
    'measured higher',
    'A source the inventory lacks',
    ESTIMATE('19.8'),
    '+19.8 kg/h',
    ESTIMATE('0'),
    'Agree within the range',
    VENT,
    'Change…',
  ]);
  await expectRow(lines.nth(1), [
    'emitting, not in the inventory',
    'A source the inventory lacks',
    '—',
    '+5 kg/h ± 50%',
    ESTIMATE('0'),
    'Agree within the range',
    COMPRESSOR,
    'Change…',
  ]);
  // The totals before the adjustments stay as they were; after them, West is compared too:
  // 20 + 3 + 5 kg/h of inventory against 20 + 3.2 + 5 measured.
  await expect(totals.locator('p').first()).toHaveText(/^2 sites compared: inventory 3\.2 kg\/h /);
  await expect(view.getByTestId('tw-reconcile-adjusted')).toHaveText(
    /^After the investigations’ adjustments, 3 sites compared: inventory 28 kg\/h \([\d.,]+ to [\d.,]+\), measured 28\.2 kg\/h \([\d.,]+ to [\d.,]+\), gap 0\.2 kg\/h \([\d.,-]+ to [\d.,]+\)\. Agree within the range$/,
  );

  // Central's rows begin with its investigation.
  const sites = view.getByTestId('tw-reconcile-sites').locator('tbody tr');
  await sites.nth(0).getByRole('button', { name: 'Show the rows of Central' }).click();
  const found = view.getByTestId('tw-reconcile-site').getByTestId('tw-reconcile-site-investigation');
  await expect(found.locator('dd')).toHaveText(['A source the inventory lacks', VENT, '+19.8 kg/h']);
  await expect(found.getByRole('button')).toHaveText('Change the investigation…');

  // Changing an investigation keeps what is not changed; removing it leaves the site unexplained.
  await found.getByRole('button').click();
  await expect(dialog.getByTestId('tw-investigation-explanation')).toHaveValue(VENT);
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-dialog-cancel').click();
  await expect(dialog).toBeHidden();
  await lines.nth(1).getByRole('button', { name: 'Change the investigation of West' }).click();
  await expect(dialog.getByTestId('tw-investigation-uncertainty')).toHaveValue('50');
  await dialog.getByTestId('tw-investigation-remove').click();
  await app.giveReason('Recorded against the wrong site');
  await expect(dialog).toBeHidden();
  await expect(summary).toHaveText('2 sites call for an investigation. 1 is explained.');
  await expect(lines.nth(1).locator('td').nth(1)).toHaveText('not investigated');

  // The log holds each investigation recorded and removed; the refusal recorded nothing.
  await page.getByRole('tab', { name: 'Log' }).click();
  const entries = page.locator('tr[data-action="project.investigation"]');
  await expect(entries).toHaveCount(3);
  await expect(entries.filter({ hasText: 'Site visit of 2026-03-10' })).toContainText('Central');
  await expect(entries.filter({ hasText: 'Contractor survey of 2026-04-02' })).toContainText('recorded');
  await expect(entries.filter({ hasText: 'Recorded against the wrong site' })).toContainText('removed');

  // The investigations are saved with the project and come back when it is opened.
  const { path } = await app.saveProject();
  await app.openProject(path);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await app.menu('Methane', 'Reconcile');
  await view.getByTestId('tw-reconcile-run').click();
  await expect(view.getByTestId('tw-reconcile-stale')).toHaveCount(0);
  await expect(view.getByTestId('tw-reconcile-adjusted')).toHaveText(
    /^After the investigations’ adjustments, 2 sites compared: inventory 23 kg\/h \([\d.,]+ to [\d.,]+\), measured 23\.2 kg\/h \([\d.,]+ to [\d.,]+\), gap 0\.2 kg\/h \([\d.,-]+ to [\d.,]+\)\. Agree within the range$/,
  );
  await expect(summary).toHaveText('2 sites call for an investigation. 1 is explained.');
  await expectRow(lines.nth(0), [
    'measured higher',
    'A source the inventory lacks',
    ESTIMATE('19.8'),
    '+19.8 kg/h',
    ESTIMATE('0'),
    'Agree within the range',
    VENT,
  ]);
});
