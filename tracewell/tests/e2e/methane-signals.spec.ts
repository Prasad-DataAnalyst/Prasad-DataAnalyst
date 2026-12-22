/**
 * A site's operating hours from its run signals (FR-MET-05, SAD decision D-50), in both editions.
 *
 * The first test gives the run statuses of three compressors, kept on change, the operating data
 * role from Methane › Dataset role…: the dialog finds the columns, lists the column's states and
 * suggests what each means. The reconciliation then shows how long each site ran and for how long
 * nothing is known of it, a site's rows show each compressor, and a state given another meaning
 * changes the hours. The hours are worked out here from the file's rows, half hour by half hour,
 * and by an independent checker from the verifier package alone.
 *
 * The second reads power readings against a threshold, from a column a step made, which then cannot
 * be removed while the role names it.
 */
import { readFileSync } from 'node:fs';
import type { Locator, Page } from '@playwright/test';
import { fixturePath } from './files';
import { expect, test, type AppDriver } from './fixtures';
import { runOracle } from './oracle';

const FIXTURE = 'csv_run_status_on_change.csv';
const PERIOD = { from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1) };
const HALF_HOUR = 1_800_000;

const INVENTORY = [
  'Site,Source,Emission rate (kg/h)',
  'North,K-101 seal,2.0',
  'North,K-102 vent,1.0',
  'South,K-201 seal,1.0',
].join('\n');
const SURVEY = [
  'Site,Source,Rate (kg/h),Detected at',
  'North,K-101 seal,4.0,2026-04-14T10:00:00Z',
  'South,K-201 seal,2.0,2026-07-02T10:00:00Z',
].join('\n');

/** The hours of 2026 a site and each of its compressors ran, were stopped and are not known, from the file's rows. */
function hoursOf(site: string, running: readonly string[], stopped: readonly string[]): Map<string, number[]> {
  const rows = readFileSync(fixturePath(FIXTURE), 'utf8')
    .trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(','))
    .filter((r) => r[0] === site)
    .map((r) => ({ equipment: r[1] ?? '', at: Date.parse(r[2] ?? ''), status: r[3] ?? '' }));
  const names = [...new Set(rows.map((r) => r.equipment))].sort();
  const hours = new Map([site, ...names].map((n) => [n, [0, 0, 0]]));
  const add = (name: string, state: number) => {
    const h = hours.get(name);
    if (h !== undefined) h[state] = (h[state] ?? 0) + 0.5;
  };
  // Every status changes on the hour or the half hour, so the state in each half hour is one state.
  for (let t = PERIOD.from; t < PERIOD.to; t += HALF_HOUR) {
    const states = names.map((name) => {
      const own = rows.filter((r) => r.equipment === name);
      const now = own.filter((r) => r.at <= t).at(-1);
      // After its last status nothing is known.
      if (now === undefined || !own.some((r) => r.at > t)) return 2;
      return running.includes(now.status) ? 0 : stopped.includes(now.status) ? 1 : 2;
    });
    names.forEach((name, i) => add(name, states[i] ?? 2));
    add(site, states.includes(0) ? 0 : states.every((s) => s === 1) ? 1 : 2);
  }
  return hours;
}

const shown = (hours: number) => hours.toLocaleString('en-US');

async function giveRole(app: AppDriver, role: Locator, kind: string, reason: string, technology?: string) {
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption(kind);
  if (technology !== undefined) await role.getByTestId('tw-methane-role-technology').selectOption(technology);
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason(reason);
  await expect(role).toBeHidden();
}

async function setPeriod(app: AppDriver, page: Page, view: Locator, from: string, to: string) {
  await view.getByTestId('tw-reconcile-settings').click();
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill(from);
  await settings.getByTestId('tw-reconciliation-to').fill(to);
  await settings.getByTestId('tw-reconciliation-iterations').fill('1000');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The period to report');
  await expect(settings).toBeHidden();
}

test('run statuses kept on change give each site its operating hours, equipment by equipment, and an outside checker finds the same', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  await app.importText('inventory.csv', INVENTORY);
  await giveRole(app, role, 'inventory', 'Operator inventory for 2026');
  await app.importText('survey.csv', SURVEY);
  await giveRole(app, role, 'measurements', 'Aerial surveys of 2026', 'aerial-lidar');

  // The dataset has no column of hours but one of statuses: the dialog starts from its readings.
  await app.importFixture(FIXTURE);
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('operations');
  const from = role.getByTestId('tw-methane-role-hours-from');
  await expect(from).toHaveValue('signal');
  await expect(role.getByTestId('tw-methane-role-site')).toHaveValue(await app.columnId('Site'));
  await expect(role.getByTestId('tw-methane-role-signal')).toHaveValue(await app.columnId('Run status'));
  await expect(role.getByTestId('tw-methane-role-equipment')).toHaveValue(await app.columnId('Compressor'));
  await expect(role.getByTestId('tw-methane-role-time')).toHaveValue(await app.columnId('Timestamp'));
  await expect(role.getByTestId('tw-methane-role-test')).toHaveValue('states');

  // Each status with its rows and a meaning to start from; a lost link says nothing of the machine.
  const states = role.getByTestId('tw-methane-role-states').locator('tbody tr');
  await expect(states).toHaveText([
    /^RUN\s*11/,
    /^STOP\s*8/,
    /^TRIP\s*2/,
    /^COMM FAIL\s*1/,
    /^no value\s*1\s*Not known$/,
  ]);
  const means = (state: string) => role.getByLabel(`What ${state} means`, { exact: true });
  await expect(means('RUN')).toHaveValue('running');
  await expect(means('STOP')).toHaveValue('stopped');
  await expect(means('TRIP')).toHaveValue('stopped');
  await expect(means('COMM FAIL')).toHaveValue('unknown');

  // A column of hours is asked for in place of the readings, and the choices made before come back.
  await from.selectOption('hours');
  await expect(role.getByTestId('tw-methane-role-hours')).toBeVisible();
  await expect(role.getByTestId('tw-methane-role-states')).toHaveCount(0);
  await from.selectOption('signal');
  await expect(means('TRIP')).toHaveValue('stopped');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Run statuses from the historian');
  await expect(role).toBeHidden();

  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await setPeriod(app, page, view, '2026-01-01', '2026-12-31');
  await view.getByTestId('tw-reconcile-run').click();
  const sites = view.getByTestId('tw-reconcile-sites').locator('tbody tr');
  await expect(sites.locator('th')).toHaveText(['North', 'South']);

  // North's compressors take turns: it ran for less than their hours added up, and its link was
  // lost for two days. South's record ends in October.
  const north = hoursOf('North', ['RUN'], ['STOP', 'TRIP']);
  const south = hoursOf('South', ['RUN'], ['STOP', 'TRIP']);
  expect(north.get('North')).toEqual([8708.5, 3.5, 48]);
  expect(south.get('South')).toEqual([4428, 2454, 1878]);
  const operating = (k: number) => sites.nth(k).locator('td').nth(8);
  await expect(operating(0)).toHaveText('8,708.5 h (99.4%) 48 h not known', { useInnerText: true });
  await expect(operating(1)).toHaveText('4,428 h (50.5%) 1,878 h not known', { useInnerText: true });
  // Each measured rate counts for the share of the year the site ran: 4 kg/h × 8,708.5 of 8,760 hours.
  await expect(sites.nth(0).locator('td').nth(2)).toHaveText(/^3\.98/);
  await expect(sites.nth(1).locator('td').nth(2)).toHaveText(/^1\.01/);

  // North's rows: each compressor's hours, its longest reading, and the rows they come from.
  await sites.nth(0).getByRole('button', { name: 'North' }).click();
  const signals = view.getByTestId('tw-reconcile-site-signals');
  await expect(view.getByTestId('tw-reconcile-site-signals-summary')).toHaveText(
    'Any of its equipment ran for 8,708.5 h of the period. For 48 h the readings do not say whether the site operated.',
  );
  for (const name of ['K-101', 'K-102']) {
    const [ran, stopped] = north.get(name) ?? [];
    const cells = signals.locator(`tr[data-equipment="${name}"] td`);
    await expect(cells.nth(1)).toHaveText(shown(ran ?? NaN));
    await expect(cells.nth(2)).toHaveText(shown(stopped ?? NaN));
  }
  // K-102 was stopped from the evening of 14 March to 1 October: 200 days and 6.5 hours.
  const longest = signals.locator('tr[data-equipment="K-102"] td').nth(3);
  await expect(longest).toHaveText(/^4,806\.5 from row 8$/);
  await longest.getByRole('button').click();
  await expect(page.getByRole('tab', { name: 'csv_run_status_on_change', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(await app.cell(7, 'Run status')).toHaveText('STOP');

  // The maintenance log says K-101 ran while its link was lost: the state is given that meaning.
  await app.menu('Methane', 'Dataset role…');
  await expect(means('COMM FAIL')).toHaveValue('unknown');
  await means('COMM FAIL').selectOption('running');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The maintenance log says K-101 ran');
  await expect(role).toBeHidden();
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(
    page.locator('tr[data-action="dataset.methane"]').filter({ hasText: 'The maintenance log says K-101 ran' }),
  ).toContainText('run signal');
  await page.getByRole('tab', { name: 'Reconciliation', exact: true }).click();
  await view.getByTestId('tw-reconcile-run').click();
  await expect(operating(0)).toHaveText('8,756.5 h (100%)', { useInnerText: true });

  // The verifier package gives every reading with the hours it holds; from them and nothing else
  // the checker works out the same hours for each site.
  await view.getByTestId('tw-reconcile-export-verifier').click();
  const status = view.getByTestId('tw-reconcile-export-status');
  await expect(status).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  const download = page.waitForEvent('download');
  await status.getByTestId('tw-reconcile-export-save').click();
  const d = await download;
  const path = test.info().outputPath(d.suggestedFilename());
  await d.saveAs(path);
  const facts = runOracle('check_methane.py', [path]) as {
    problems: string[];
    signals: { problems: string[]; readings: number; hours: Record<string, number[]> };
    workbook: { problems: string[]; hours: (string | number | null)[][] };
  };
  expect(facts.problems).toEqual([]);
  expect(facts.signals.problems).toEqual([]);
  expect(facts.signals.readings).toBe(23);
  const now = hoursOf('North', ['RUN', 'COMM FAIL'], ['STOP', 'TRIP']).get('North');
  expect(facts.signals.hours).toEqual({ North: now, South: south.get('South') });
  expect(facts.workbook.problems).toEqual([]);
  expect(facts.workbook.hours).toEqual([
    ['North', 8756.5, 0, 8756.5 / 8760],
    ['South', 4428, 1878, 4428 / 8760],
  ]);

  // The role is saved with the project as it was given.
  const { path: saved } = await app.saveProject();
  await app.openProject(saved);
  await page.getByTestId('tw-open-report').getByRole('button', { name: 'Close' }).click();
  await page
    .getByRole('tree', { name: 'Project' })
    .getByRole('treeitem')
    .filter({ has: page.locator('.tw-tree-label', { hasText: /^csv_run_status_on_change$/ }) })
    .click();
  await page
    .getByTestId('tw-properties')
    .getByRole('button', { name: 'Methane role of csv_run_status_on_change' })
    .click();
  await expect(from).toHaveValue('signal');
  await expect(means('COMM FAIL')).toHaveValue('running');
  await expect(means('TRIP')).toHaveValue('stopped');
});

test('power readings held to a threshold, in a column a step made, which cannot be removed while the role names it', async ({
  app,
  page,
}) => {
  await app.open();
  const role = page.getByTestId('tw-methane-role-dialog');
  await app.importText('survey.csv', ['Site,Rate (kg/h),Day', 'North,4,2026-01-05'].join('\n'));
  await giveRole(app, role, 'measurements', 'The January survey', 'aerial-lidar');
  // One site's own meter, in no order: 60 hours running, 36 stopped and 144 running.
  await app.importText(
    'power.csv',
    [
      'Site,Read at,Power (kW)',
      'North,2026-01-11T00:00:00Z,0',
      'North,2026-01-01T00:00:00Z,350.5',
      'North,2026-01-05T00:00:00Z,360.25',
      'North,2026-01-03T12:00:00Z,12.5',
    ].join('\n'),
  );
  await page.getByTestId(`tw-header-menu-${await app.columnId('Power')}`).click();
  await page.getByTestId('tw-header-action-convert').click();
  const convert = page.getByTestId('tw-convert-dialog');
  await convert.getByTestId('tw-convert-unit').fill('MW');
  await convert.getByRole('radio', { name: 'Add a converted column' }).check();
  await expect(convert.getByTestId('tw-convert-preview')).toContainText('Formula');
  await convert.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The control room works in MW');
  await expect(convert).toBeHidden();

  // The step's column can be read like the file's own; a number is held to a threshold in its unit.
  await app.menu('Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('operations');
  await expect(role.getByTestId('tw-methane-role-hours-from')).toHaveValue('signal');
  const signal = role.getByTestId('tw-methane-role-signal');
  await expect(signal.locator('option')).toHaveText(['Choose…', 'Site', 'Power', 'Power (MW)']);
  await signal.selectOption({ label: 'Power (MW)' });
  await expect(role.getByTestId('tw-methane-role-equipment')).toHaveValue('');
  await expect(role.getByTestId('tw-methane-role-test')).toHaveValue('above');
  const threshold = role.getByLabel('Threshold (MW)');
  await threshold.fill('some');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Running above 50 kW');
  await expect(role.getByRole('alert')).toContainText('the threshold is not a finite number');
  await threshold.fill('0.05');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Running above 50 kW');
  await expect(role).toBeHidden();

  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await setPeriod(app, page, view, '2026-01-01', '2026-01-10');
  await view.getByTestId('tw-reconcile-run').click();
  const site = view.getByTestId('tw-reconcile-sites').locator('tbody tr');
  await expect(site.locator('td').nth(8)).toHaveText('204 h (85%)', { useInnerText: true });
  await site.getByRole('button', { name: 'North' }).click();
  const cells = view.getByTestId('tw-reconcile-site-signals').locator('tbody td');
  await expect(cells.nth(0)).toHaveText('the site itself');
  await expect(cells.nth(1)).toHaveText('204');
  await expect(cells.nth(2)).toHaveText('36');

  // Without its step the role would name a column that is not there: the engine says what to do first.
  await page
    .getByRole('tree', { name: 'Project' })
    .getByRole('treeitem')
    .filter({ has: page.locator('.tw-tree-label', { hasText: /MW/ }) })
    .click();
  await page.getByTestId('tw-properties').getByRole('button', { name: 'Remove step…' }).click();
  await app.giveReason('Back to kW');
  const refused = page.getByRole('alert');
  await expect(refused).toContainText('would remove column Power (MW), which the methane role of dataset');
  await expect(refused).toContainText("Change the dataset's methane role first.");
  await expect(page.getByTestId('tw-properties').getByRole('button', { name: 'Remove step…' })).toBeVisible();
});
