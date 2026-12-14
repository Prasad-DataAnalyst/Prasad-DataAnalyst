/**
 * The reconciliation report (FR-MET-12, SAD decision D-40), in both editions: an Analyst exports it
 * from Methane › Reconcile; the engine works the reconciliation out again, writes the report, reads
 * it back and packages it, and the view shows each read-back check before it offers the package.
 * An independent oracle then reads the package: its checksums, its manifest's files, its audit log
 * linked entry to entry, and the report read by two PDF readers that both find its checksums. The
 * export is logged; a Reviewer cannot export.
 */
import { expect, test } from './fixtures';
import { runOracle } from './oracle';

const INVENTORY = ['Site,Source,Emission rate (kg/h)', 'North,K-101 seal,2.0', 'South,W7 pneumatic,0.5'].join('\n');

// North is measured far above its inventory, whatever the draws; Pad 9 is not in the inventory.
const SURVEY = [
  'Site,Source,Rate (kg/h),Detected at',
  'North,K-101 seal,40,2026-03-02T10:00:00Z',
  'South,W7 pneumatic,0.6,2026-03-02T11:00:00Z',
  'Pad 9,Vent,5.0,2026-03-02T12:00:00Z',
].join('\n');

test('the reconciliation report is read back, checked and offered as a package that an independent reader verifies', async ({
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

  // Without settings there is nothing to export.
  await app.menu('Methane', 'Reconcile');
  const view = page.getByTestId('tw-reconcile-view');
  await expect(view.getByTestId('tw-reconcile-export')).toBeDisabled();
  await view.getByTestId('tw-reconcile-settings').click();
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill('2026-01-01');
  await settings.getByTestId('tw-reconciliation-to').fill('2026-12-31');
  await settings.getByTestId('tw-reconciliation-iterations').fill('1000');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Calendar year 2026');
  await expect(settings).toBeHidden();

  // The export reconciles again by itself: the view need not have reconciled first.
  await view.getByTestId('tw-reconcile-export').click();
  const status = view.getByTestId('tw-reconcile-export-status');
  await expect(status).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  const checks = status.getByTestId('tw-validation').locator('li');
  await expect(checks).toHaveCount(10);
  for (const ok of await checks.evaluateAll((items) => items.map((i) => i.getAttribute('data-ok'))))
    expect(ok).toBe('true');
  await expect(status.getByTestId('tw-check-RB-PDF-TEXT').first()).toContainText('Every line reads back as laid out');
  // North is measured higher and Pad 9 is detected but not in the inventory: two sites to investigate.
  await expect(status).toContainText('2 sites to investigate');

  const download = page.waitForEvent('download');
  await status.getByTestId('tw-reconcile-export-save').click();
  const d = await download;
  expect(d.suggestedFilename()).toMatch(/-e_[0-9a-f]{8}\.zip$/);
  const path = test.info().outputPath(d.suggestedFilename());
  await d.saveAs(path);
  const facts = runOracle('check_methane.py', [path]) as {
    ok: boolean;
    problems: string[];
    entries: string[];
    owner: string;
    output: string;
    lastAction: string;
    pages: number;
    poppler_pages: number;
    version: string;
    page_size: string;
    title: string;
    poppler_title: string;
    author: string;
    names_project: boolean;
    missing: string[];
    readme_names_reconciliation: boolean;
    readme_lists_open_warnings: boolean;
  };
  expect(facts.problems).toEqual([]);
  expect(facts.ok).toBe(true);
  expect(facts.entries).toEqual([
    'CHECKSUMS.sha256',
    'README.txt',
    'audit.jsonl',
    'manifest.json',
    'reconciliation.pdf',
  ]);
  expect(facts.owner).toContain('Prasad');
  expect(facts.output).toBe('reconciliation-report');
  // The package holds the log as it stood when the export was made: its last entry, the settings.
  expect(facts.lastAction).toBe('project.reconciliation');
  expect(facts.poppler_pages).toBe(facts.pages);
  expect(facts.version).toBe('1.7');
  expect(facts.page_size).toContain('(A4)');
  expect(facts.title).toBe(facts.poppler_title);
  expect(facts.title).toMatch(/^Methane reconciliation: /);
  expect(facts.author).toContain('Prasad');
  expect(facts.names_project).toBe(true);
  // Both readers find the reconciliation's, the technologies', the library's, the pack's and both sources' checksums.
  expect(facts.missing).toEqual([]);
  expect(facts.readme_names_reconciliation).toBe(true);
  expect(facts.readme_lists_open_warnings).toBe(true);

  // The export is logged.
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action="export.create"]')).toHaveCount(1);

  // A Reviewer cannot export.
  await app.menu('File', 'Switch profile…');
  const profile = page.getByTestId('tw-profile-dialog');
  await profile.getByRole('radio', { name: 'A new profile' }).check();
  await profile.getByTestId('tw-profile-name').fill('Jane');
  await profile.getByTestId('tw-profile-role').selectOption('Reviewer');
  await profile.getByRole('button', { name: 'Switch' }).click();
  await expect(page.getByTestId('tw-status-user')).toHaveText('Jane · Reviewer');
  await app.menu('Methane', 'Reconcile');
  await expect(view.getByTestId('tw-reconcile-export')).toBeDisabled();
});
