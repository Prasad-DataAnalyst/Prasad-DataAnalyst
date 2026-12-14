/**
 * The reconciliation report, the OGMP 2.0 workbook and the verifier package (FR-MET-12, SAD
 * decision D-40), in both editions: an Analyst exports each from Methane › Reconcile; the engine
 * works the reconciliation out again, writes the output, reads it back and packages it, and the
 * view shows each read-back check before it offers the package. An independent oracle then reads
 * each package: its checksums, its manifest's files, its audit log linked entry to entry, the
 * report read by two PDF readers that both find its checksums, the workbook read by openpyxl, its
 * numbers stored as numbers and its days as dates, and the verifier package's JSON, rows read by
 * the csv module and source files byte for byte. Each export is logged; a Reviewer cannot export.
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

test('the reconciliation report, the OGMP workbook and the verifier package are read back, checked and offered as packages that independent readers verify', async ({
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
  await expect(view.getByTestId('tw-reconcile-export-workbook')).toBeDisabled();
  await expect(view.getByTestId('tw-reconcile-export-verifier')).toBeDisabled();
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

  // The OGMP 2.0 workbook: every cell read back as written, then read by openpyxl.
  await view.getByTestId('tw-reconcile-export-workbook').click();
  await expect(status).toHaveAttribute('data-output', 'ogmp-workbook');
  await expect(status).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  await expect(status.getByRole('heading', { name: 'OGMP workbook' })).toBeVisible();
  await expect(checks).toHaveCount(10);
  for (const ok of await checks.evaluateAll((items) => items.map((i) => i.getAttribute('data-ok'))))
    expect(ok).toBe('true');
  await expect(status.getByTestId('tw-check-RB-XLSX-VALUES').first()).toContainText('Every cell reads back as written');
  await expect(status).toContainText('2 sites to investigate');
  const workbookDownload = page.waitForEvent('download');
  await status.getByTestId('tw-reconcile-export-save').click();
  const wd = await workbookDownload;
  const workbookPath = test.info().outputPath(`workbook-${wd.suggestedFilename()}`);
  await wd.saveAs(workbookPath);
  const book = runOracle('check_methane.py', [workbookPath]) as {
    ok: boolean;
    problems: string[];
    entries: string[];
    output: string;
    readme_names_reconciliation: boolean;
    workbook: {
      problems: string[];
      sheets: string[];
      title: string;
      creator: string;
      summary: Record<string, string | number>;
      sites: (string | null)[][];
      visits: (string | number)[][];
      missing: string[];
    };
  };
  expect(book.problems).toEqual([]);
  expect(book.ok).toBe(true);
  expect(book.entries).toEqual([
    'CHECKSUMS.sha256',
    'README.txt',
    'audit.jsonl',
    'manifest.json',
    'ogmp-reconciliation.xlsx',
  ]);
  expect(book.output).toBe('ogmp-workbook');
  expect(book.readme_names_reconciliation).toBe(true);
  const w = book.workbook;
  expect(w.problems).toEqual([]);
  expect(w.sheets).toEqual([
    'Summary',
    'Sites',
    'Visits',
    'Investigations',
    'Coverage',
    'Datasets',
    'Left out and noted',
    'Technologies',
    'Decisions',
  ]);
  expect(w.title).toMatch(/^OGMP 2\.0 reconciliation: /);
  expect(w.creator).toContain('Prasad');
  expect(w.summary['Period, first day']).toBe('2026-01-01');
  expect(w.summary['Period']).toBe(8760);
  expect(w.summary['Sites']).toBe(3);
  expect(w.summary['Sites compared']).toBe(2);
  expect(w.summary['Sites not in the inventory']).toBe(1);
  expect(w.summary['Sites to investigate']).toBe(2);
  expect(w.summary['Draws per rate']).toBe(1000);
  expect(w.sites.map((s) => s[0])).toEqual(['North', 'Pad 9', 'South']);
  expect(w.sites[0]?.slice(1, 4)).toEqual(['compared', 'measured higher', 'measured higher than the inventory']);
  expect(w.sites[1]?.slice(1, 4)).toEqual(['not in the inventory', null, 'detected but not in the inventory']);
  // One visit a site: the survey's day, its rate and its one measurement.
  expect(w.visits).toEqual([
    ['North', 'survey', 'aerial-lidar', '2026-03-02', 40, 1, 0],
    ['Pad 9', 'survey', 'aerial-lidar', '2026-03-02', 5, 1, 0],
    ['South', 'survey', 'aerial-lidar', '2026-03-02', 0.6, 1, 0],
  ]);
  // The reconciliation's, the technologies', the library's, the pack's and both sources' checksums.
  expect(w.missing).toEqual([]);

  // The verifier package: the report and the workbook, the reconciliation and the technologies as
  // canonical JSON, every row read with what the reconciliation made of it, and the source files.
  await view.getByTestId('tw-reconcile-export-verifier').click();
  await expect(status).toHaveAttribute('data-output', 'verifier-package');
  await expect(status).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  await expect(status.getByRole('heading', { name: 'Verifier package' })).toBeVisible();
  // Report 4, workbook 4, JSON 2 and rows 2 × 5, the package's 2, and all but those again inside.
  await expect(checks).toHaveCount(42);
  for (const ok of await checks.evaluateAll((items) => items.map((i) => i.getAttribute('data-ok'))))
    expect(ok).toBe('true');
  await expect(status.getByTestId('tw-check-RB-JSON-CONTENT').first()).toContainText(
    'The JSON reads back as written, with its checksum',
  );
  const verifierDownload = page.waitForEvent('download');
  await status.getByTestId('tw-reconcile-export-save').click();
  const vd = await verifierDownload;
  const verifierPath = test.info().outputPath(`verifier-${vd.suggestedFilename()}`);
  await vd.saveAs(verifierPath);
  const evidence = runOracle('check_methane.py', [verifierPath]) as {
    ok: boolean;
    problems: string[];
    entries: string[];
    output: string;
    missing: string[];
    workbook: { problems: string[]; missing: string[] };
    evidence: { problems: string[]; rows: Record<string, { header: string[]; rows: string[][] }>; originals: number };
  };
  expect(evidence.problems).toEqual([]);
  expect(evidence.ok).toBe(true);
  expect(evidence.output).toBe('verifier-package');
  expect(evidence.entries.filter((e) => !/^(originals|rows)\//.test(e))).toEqual([
    'CHECKSUMS.sha256',
    'README.txt',
    'audit.jsonl',
    'manifest.json',
    'ogmp-reconciliation.xlsx',
    'reconciliation.json',
    'reconciliation.pdf',
    'technologies.json',
  ]);
  expect(
    evidence.entries
      .filter((e) => e.startsWith('originals/'))
      .map((e) => e.replace(/^originals\/[0-9a-f]{64}\//, ''))
      .sort(),
  ).toEqual(['inventory.csv', 'survey.csv']);
  expect(evidence.missing).toEqual([]);
  expect(evidence.workbook.problems).toEqual([]);
  const e = evidence.evidence;
  expect(e.problems).toEqual([]);
  expect(e.originals).toBe(2);
  expect(e.rows['inventory']?.header).toEqual([
    'Row ID',
    'Outcome',
    'For site',
    'Counted as',
    'On day',
    'For source',
    'Rate read [kg/h]',
    'Uncertainty used [%]',
    'Why',
  ]);
  expect(e.rows['inventory']?.rows.map((r) => r.slice(0, 7))).toEqual([
    ['0', 'counted', 'North', 'inventory rate', '', 'K-101 seal', '2'],
    ['1', 'counted', 'South', 'inventory rate', '', 'W7 pneumatic', '0.5'],
  ]);
  expect(e.rows['survey']?.rows.map((r) => r.slice(0, 7))).toEqual([
    ['0', 'counted', 'North', 'detection', '2026-03-02', 'K-101 seal', '40'],
    ['1', 'counted', 'South', 'detection', '2026-03-02', 'W7 pneumatic', '0.6'],
    ['2', 'counted', 'Pad 9', 'detection', '2026-03-02', 'Vent', '5'],
  ]);

  // Each export is logged.
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action="export.create"]')).toHaveCount(3);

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
  await expect(view.getByTestId('tw-reconcile-export-workbook')).toBeDisabled();
  await expect(view.getByTestId('tw-reconcile-export-verifier')).toBeDisabled();
});
