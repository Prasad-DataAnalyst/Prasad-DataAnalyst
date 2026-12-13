/**
 * Attribution (FR-MET-03, SAD decision D-38), in both editions. The settings and the wind direction
 * column: a new project offered the usual settings, settings refused with the engine's words, set
 * with a reason, changed, named in the log and saved with the project; and measurements given the
 * column of the directions the wind blew from, which only a column of numbers with no unit fits.
 * Then Methane › Attribute: settings asked for first; plumes that name no site attributed to the
 * equipment upwind of them, worked out by hand from their positions and winds; the map drawing them,
 * the equipment and a line to each candidate; the list by status, a page at a time; a plume's
 * candidates picked in the list and on the map; what became of each dataset's rows; and a change to
 * the project marked until it is attributed again. Last, Methane › Reconcile: the plumes naming no
 * site left out without attribution settings, and with them counted at the site they are
 * attributed to, the others left out saying why, and a site's rows saying which were attributed.
 */
import type { Locator } from '@playwright/test';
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

// Two sites 167 m apart, north and south of each other: North's compressor seal, with its tank 33 m
// north of it, and South's wellpad.
const EQUIPMENT = [
  'Site,Asset,Source,Latitude,Longitude',
  'North,Compressor,K-101 seal,57.1000,-2.1000',
  'North,Tank farm,Tank T-1,57.1003,-2.1000',
  'South,Wellpad,W7 pneumatic,57.0985,-2.1000',
].join('\n');

// Plumes that name no site, but the last. The first three were seen at one point, 78 m south of
// the seal and 89 m north of the wellpad: with the wind from the north only North's sources are
// upwind of it, with the wind from the south only South's, and with no wind both count. The fourth
// is within 50 m of both of North's sources, the wellpad 178 m off and crosswind. The fifth has
// nothing within 200 m. The sixth is 56 m north of the wellpad, every source crosswind. The seventh
// has no position, and the eighth a wind of 400°, read as none, so the wellpad 167 m off counts.
const PLUMES = [
  'Site,Rate (kg/h),Detected at,Wind direction,Latitude,Longitude',
  ',4.0,2026-03-02T10:00:00Z,0,57.0993,-2.1000',
  ',2.5,2026-03-02T10:05:00Z,180,57.0993,-2.1000',
  ',3.1,2026-03-02T10:10:00Z,,57.0993,-2.1000',
  ',1.2,2026-03-02T10:15:00Z,90,57.1001,-2.1000',
  ',6.0,2026-03-02T10:20:00Z,200,57.2000,-2.1000',
  ',0.8,2026-03-02T10:25:00Z,90,57.0990,-2.1000',
  ',2.2,2026-03-02T10:30:00Z,270,,',
  ',1.9,2026-03-02T10:35:00Z,400,57.1000,-2.1001',
  'North,5.0,2026-03-02T10:40:00Z,0,57.1000,-2.1000',
].join('\n');

async function cells(row: Locator): Promise<string[]> {
  return row.locator('th, td').allInnerTexts();
}

test('plumes attributed to the equipment upwind, on the map and in the list, a plume’s candidates picked, and a change marked', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  await app.importText('equipment.csv', EQUIPMENT);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('locations');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Equipment register');
  await expect(role).toBeHidden();
  await app.importText('plumes.csv', PLUMES);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await expect(role.getByTestId('tw-methane-role-wind')).toHaveValue(await app.columnId('Wind direction'));
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey of the plumes');
  await expect(role).toBeHidden();

  // Without settings the view says what to set, and cannot attribute.
  await app.menu('Methane', 'Attribute');
  const view = page.getByTestId('tw-attribute-view');
  await expect(view.locator('.tw-empty')).toContainText('Set the radius');
  await expect(view.getByTestId('tw-attribute-run')).toBeDisabled();
  await view.getByTestId('tw-attribute-settings').click();
  const settings = page.getByTestId('tw-attribution-dialog');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The usual settings');
  await expect(settings).toBeHidden();
  await expect(view).toContainText(
    'within 200 m, 50 m whatever the wind, 45° either side of the wind; nothing is recorded',
  );
  await view.getByTestId('tw-attribute-run').click();
  await expect(page.getByTestId('tw-announcer')).toHaveText(/: finished\.$/);

  const summary = view.getByTestId('tw-attribute-summary');
  await expect(summary).toContainText(
    '8 measurements name no site: 3 attributed, 2 ambiguous, 2 unattributed and 1 not placed. The locations datasets place 3 sites, assets and sources.',
  );

  // The map draws the seven plumes placed, the three sources and a line to each candidate.
  const map = view.getByTestId('tw-attribute-map');
  await expect(map).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
  await expect(map).toHaveAttribute('data-measurements', '7');
  await expect(map).toHaveAttribute('data-equipment', '3');
  await expect(map).toHaveAttribute('data-links', '18');
  await expect(view.getByTestId('tw-attribute-legend').locator('li')).toHaveText([
    'Equipment',
    'Attributed',
    'Ambiguous',
    'Unattributed',
    'A candidate that counts',
    'A candidate the wind rules out',
    'Upwind of the picked measurement, within the radius',
  ]);

  // The list, in row order: what each plume was attributed to, its wind and its candidates.
  const rows = view.getByTestId('tw-attribute-rows').locator('tbody tr');
  await expect(rows).toHaveCount(8);
  expect(await cells(rows.nth(0))).toEqual(['plumes, row 1', 'Attributed', 'North', '', '', '0', '2 of 3', '78']);
  expect(await cells(rows.nth(1))).toEqual([
    'plumes, row 2',
    'Attributed',
    'South',
    'Wellpad',
    'W7 pneumatic',
    '180',
    '1 of 3',
    '78',
  ]);
  expect(await cells(rows.nth(2))).toEqual([
    'plumes, row 3',
    'Ambiguous',
    'North and South',
    '',
    '',
    '',
    '3 of 3',
    '78',
  ]);
  expect(await cells(rows.nth(3))).toEqual(['plumes, row 4', 'Attributed', 'North', '', '', '90', '2 of 3', '11.1']);
  expect(await cells(rows.nth(4))).toEqual(['plumes, row 5', 'Unattributed', '', '', '', '200', '0 of 0', '']);
  expect(await cells(rows.nth(5))).toEqual(['plumes, row 6', 'Unattributed', '', '', '', '90', '0 of 3', '55.7']);
  expect(await cells(rows.nth(6))).toEqual(['plumes, row 7', 'Not placed', '', '', '', '270', '', '']);
  expect(await cells(rows.nth(7))).toEqual([
    'plumes, row 8',
    'Ambiguous',
    'North and South',
    '',
    '',
    '',
    '3 of 3',
    '6.1',
  ]);

  // The list by status.
  const filter = view.getByTestId('tw-attribute-filter');
  await expect(filter.getByRole('radio')).toHaveText([
    'All (8)',
    'Attributed (3)',
    'Ambiguous (2)',
    'Unattributed (2)',
    'Not placed (1)',
  ]);
  await filter.getByRole('radio', { name: 'Ambiguous (2)' }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.locator('th')).toHaveText(['plumes, row 3', 'plumes, row 8']);
  await filter.getByRole('radio', { name: 'All (8)' }).click();
  await expect(rows).toHaveCount(8);

  // A plume picked in the list: what it was attributed to, and each candidate with its distance,
  // its bearing, its angle off the wind and whether it counts. The map marks it and draws round it.
  await rows.nth(1).getByRole('button').click();
  const picked = view.getByTestId('tw-attribute-picked');
  await expect(picked).toHaveAttribute('data-status', 'attributed');
  await expect(picked.getByRole('heading', { name: 'Row 2 of plumes' })).toBeFocused();
  await expect(picked.getByTestId('tw-attribute-verdict')).toHaveText(
    'Attributed Attributed to W7 pneumatic, a source of the asset Wellpad at South.',
  );
  await expect(picked).toContainText(
    'The wind blew from 180°, so a candidate beyond 50 m counts only within 45° either side of that direction. 3 candidates lie within the radius, and 1 counts.',
  );
  const candidates = picked.getByTestId('tw-attribute-candidates').locator('tbody tr');
  await expect(candidates).toHaveCount(3);
  expect(await cells(candidates.nth(0))).toEqual([
    'North',
    'Compressor',
    'K-101 seal',
    '78',
    '0',
    '180',
    'Ruled out: not upwind',
    'equipment, row 1',
  ]);
  expect(await cells(candidates.nth(1))).toEqual([
    'South',
    'Wellpad',
    'W7 pneumatic',
    '89.1',
    '180',
    '0',
    'Counts: upwind',
    'equipment, row 3',
  ]);
  expect(await cells(candidates.nth(2))).toEqual([
    'North',
    'Tank farm',
    'Tank T-1',
    '111.4',
    '0',
    '180',
    'Ruled out: not upwind',
    'equipment, row 2',
  ]);
  await expect(map).toHaveAttribute('data-picked', /:1$/);
  await expect(rows.nth(1).getByRole('button')).toHaveAttribute('aria-current', 'true');

  // The ambiguous one: flagged with both sites, not given to the nearest.
  await rows.nth(2).getByRole('button').click();
  await expect(picked.getByTestId('tw-attribute-verdict')).toHaveText(
    'Ambiguous Ambiguous: the candidates that count are at North and South. It is flagged, not given to the nearest.',
  );
  await expect(picked).toContainText(
    'The row gives no wind direction from 0 to 360°, so every candidate within 200 m counts.',
  );

  // The sixth plume, picked in the list, moves the map to it; closed, then clicked on the map, it
  // shows again, and the focus goes to its candidates.
  await rows.nth(5).getByRole('button').click();
  await expect(picked.getByTestId('tw-attribute-verdict')).toHaveText(
    'Unattributed Unattributed: the wind rules out every candidate within 200 m.',
  );
  await picked.getByTestId('tw-attribute-picked-close').click();
  await expect(picked).toBeHidden();
  await expect(rows.nth(5).getByRole('button')).toBeFocused();
  await expect(map).toHaveAttribute('data-picked', '');
  await map.scrollIntoViewIfNeeded();
  const box = (await map.boundingBox()) as { x: number; y: number; width: number; height: number };
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(map).toHaveAttribute('data-picked', /:5$/);
  await expect(picked.getByRole('heading', { name: 'Row 6 of plumes' })).toBeFocused();

  // The row not placed has no candidates; a candidate's row opens in its dataset.
  await rows.nth(6).getByRole('button').click();
  await expect(picked.getByTestId('tw-attribute-verdict')).toHaveText(
    'Not placed Not placed: the row has no position, so it has no candidates.',
  );
  await expect(picked.getByTestId('tw-attribute-candidates')).toHaveCount(0);

  // What became of each dataset's rows.
  const datasets = view.getByTestId('tw-attribute-datasets').locator('tbody tr');
  expect(await cells(datasets.nth(0))).toEqual([
    'equipment',
    'Locations of sites, assets and sources',
    '3',
    '3 rows place equipment',
  ]);
  expect(await cells(datasets.nth(1))).toEqual([
    'plumes',
    'Measurements',
    '9',
    '1 row names its site; 8 name no site: 3 attributed, 2 ambiguous, 2 unattributed and 1 not placed; 1 wind direction not from 0 to 360°, read as none',
  ]);

  // A change to the project is marked until it is attributed again. Within 150 m the wellpad is no
  // longer a candidate of the eighth plume, which goes to North.
  await view.getByTestId('tw-attribute-settings').click();
  await settings.getByTestId('tw-attribution-radius').fill('150');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Tighter radius');
  await expect(settings).toBeHidden();
  await expect(view.getByTestId('tw-attribute-stale')).toBeVisible();
  await view.getByTestId('tw-attribute-run').click();
  await expect(view.getByTestId('tw-attribute-stale')).toBeHidden();
  await expect(summary).toContainText(
    '8 measurements name no site: 4 attributed, 1 ambiguous, 2 unattributed and 1 not placed.',
  );
  expect(await cells(rows.nth(7))).toEqual(['plumes, row 8', 'Attributed', 'North', '', '', '', '2 of 2', '6.1']);

  // Attributing records nothing: the log holds the role and settings decisions only.
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action="project.attribution"]')).toHaveCount(2);
});

// North's seal and South's wellpad, as the operator's inventory gives them.
const INVENTORY = ['Site,Source,Emission rate (kg/h)', 'North,K-101 seal,2.0', 'South,W7 pneumatic,0.5'].join('\n');

/** A value and its range, as a cell of the reconciliation's sites shows them. */
const ESTIMATE = (value: string) => new RegExp(`^${value.replace('.', '\\.')}\\s+[\\d.,-]+ to [\\d.,-]+$`);

test('the plumes attributed to a site counted there by the reconciliation, and the others left out saying why', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  for (const [name, text, kind, reason] of [
    ['equipment.csv', EQUIPMENT, 'locations', 'Equipment register'],
    ['plumes.csv', PLUMES, 'measurements', 'Aerial survey of the plumes'],
    ['inventory.csv', INVENTORY, 'inventory', 'Operator inventory for 2026'],
  ] as const) {
    await app.importText(name, text);
    await app.menu('Methane', 'Dataset role…');
    await role.getByTestId('tw-methane-role-kind').selectOption(kind);
    if (kind === 'measurements') await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
    await role.getByTestId('tw-dialog-apply').click();
    await app.giveReason(reason);
    await expect(role).toBeHidden();
  }
  await app.menu('Methane', 'Reconciliation settings…');
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill('2026-01-01');
  await settings.getByTestId('tw-reconciliation-to').fill('2026-12-31');
  await settings.getByTestId('tw-reconciliation-iterations').fill('1000');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Calendar year 2026');
  await expect(settings).toBeHidden();

  // Without attribution settings, the plumes that name no site are left out, and the view says
  // what would attribute them. Only the plume naming North is measured.
  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await view.getByTestId('tw-reconcile-run').click();
  await expect(page.getByTestId('tw-announcer')).toHaveText(/: finished\.$/);
  const note = view.getByTestId('tw-reconcile-attribution');
  await expect(note).toHaveText(
    'Measurements that name no site are left out. With Methane › Attribution settings…, they are attributed to a site by their positions and the wind.',
  );
  const datasets = view.getByTestId('tw-reconcile-datasets').locator('tbody tr');
  await expect(datasets.locator('th')).toHaveText(['plumes', 'inventory']);
  await expect(datasets.nth(0).locator('td')).toHaveText([
    'Measurements',
    'Site-level measurements',
    '9',
    '1',
    'no site: 8 rows',
    '',
  ]);
  const sites = view.getByTestId('tw-reconcile-sites').locator('tbody tr');
  await expect(sites.locator('th')).toHaveText(['North', 'South']);
  await expect(sites.nth(1)).toHaveAttribute('data-status', 'not-measured');

  // With the usual attribution settings, the three plumes attributed count at their sites: North's
  // visit adds 4.0 and 1.2 kg/h to the 5.0 of the plume naming it, and South's wellpad gives 2.5.
  await app.menu('Methane', 'Attribution settings…');
  const attribution = page.getByTestId('tw-attribution-dialog');
  await attribution.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The usual settings');
  await expect(attribution).toBeHidden();
  await page.getByRole('tab', { name: 'Reconciliation', exact: true }).click();
  await expect(view.getByTestId('tw-reconcile-stale')).toBeVisible();
  await view.getByTestId('tw-reconcile-run').click();
  await expect(view.getByTestId('tw-reconcile-stale')).toHaveCount(0);
  await expect(note).toHaveText(
    'Measurements that name no site are attributed by their positions and the wind, as Methane › Attribute attributes them: within 200 m, 50 m whatever the wind, 45° either side of the wind. The locations datasets place 3 sites, assets and sources.',
  );
  await expect(datasets.nth(0).locator('td')).toHaveText([
    'Measurements',
    'Site-level measurements',
    '9',
    '4',
    'no site, and ambiguous: candidates at two or more sites count: 2 rows; no site, and no candidate near or upwind to attribute it to: 2 rows; no site, and no position to attribute it by: 1 row',
    'no site named, so the one its position and the wind attribute it to: 3 rows',
  ]);
  await expect(sites.nth(0)).toHaveAttribute('data-status', 'compared');
  await expect(sites.nth(1)).toHaveAttribute('data-status', 'compared');
  for (const [row, values] of [
    [sites.nth(0), [ESTIMATE('2'), ESTIMATE('10.2'), ESTIMATE('8.2'), ESTIMATE('5.1')]],
    [sites.nth(1), [ESTIMATE('0.5'), ESTIMATE('2.5'), ESTIMATE('2'), ESTIMATE('5')]],
  ] as const) {
    for (const [k, value] of values.entries()) {
      await expect(row.locator('td').nth(k + 1)).toHaveText(value, { useInnerText: true });
    }
  }
  await expect(sites.nth(0).locator('td').nth(6)).toHaveText('1');
  await expect(sites.nth(0).locator('td').nth(7)).toHaveText('3');

  // North's rows say which plumes were attributed to it, and each opens in the grid.
  await sites.nth(0).getByRole('button', { name: 'Show the rows of North' }).click();
  const detail = view.getByTestId('tw-reconcile-site');
  await expect(detail).toHaveAttribute('data-site', 'North');
  const visits = detail.getByTestId('tw-reconcile-site-visits').locator('tbody tr');
  await expect(visits.locator('th')).toHaveText(['2026-03-02']);
  await expect(visits.nth(0).locator('li > span:first-child')).toHaveText([
    'a row naming no source: 4 kg/h, 1 row attributed by its position',
    'a row naming no source: 1.2 kg/h, 1 row attributed by its position',
    'a row naming no source: 5 kg/h',
  ]);
  await expect(visits.nth(0).getByRole('button')).toHaveText(['1', '4', '9']);
  // South's wellpad is a source: the plume attributed to it joins its group.
  await sites.nth(1).getByRole('button', { name: 'Show the rows of South' }).click();
  await expect(detail).toHaveAttribute('data-site', 'South');
  await expect(visits.nth(0).locator('li > span:first-child')).toHaveText([
    'W7 pneumatic: 2.5 kg/h, 1 row attributed by its position',
  ]);
  await visits.nth(0).getByRole('button', { name: 'Go to row 2 of plumes' }).click();
  await expect(page.getByRole('tab', { name: 'plumes', exact: true })).toHaveAttribute('aria-selected', 'true');
});
