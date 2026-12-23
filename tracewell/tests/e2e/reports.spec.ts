/**
 * Daily and monthly reports (FR-EXP-02, SAD decision D-52): a month of a field's daily reports
 * becomes a report of a day with its month to date, and of the month, on the screen and as an Excel
 * workbook. tests/oracle/check_report.py works every figure of the workbook out again from the
 * field's own file.
 */
import { join } from 'node:path';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { fixturePath } from './files';
import { expect, test, type AppDriver } from './fixtures';
import { extract, libreOfficeRoundTrip, runOracle } from './oracle';

const FIELD = 'xlsx_daily_reports_month.xlsx';
const NAME = 'xlsx_daily_reports_month';

/** The field's daily reports with their report's tab open: A-03 is on the fifth day's sheet twice. */
async function openReport(app: AppDriver): Promise<Locator> {
  await app.open();
  await app.importFixture(FIELD);
  await app.menu('Reports', 'Daily or monthly report…');
  const view = app.page.getByTestId('tw-report-view');
  await expect(view.getByRole('alert')).toContainText(
    'A-03 has more than one row on 2026-12-05, and a report needs one row for each day.',
  );
  return view;
}

/** Leaves the second A-03 row out, and goes back to the report. */
async function excludeRepeated(app: AppDriver): Promise<void> {
  const { page } = app;
  await page.getByRole('tab', { name: NAME, exact: true }).click();
  await (await app.cell(27, 'Well')).click();
  await app.menu('Data', 'Exclude rows…');
  await app.giveReason('A-03 is on the sheet of the fifth twice');
  await page.getByRole('tab', { name: `Report ${NAME}` }).click();
}

/** A table's cells as text, row by row. */
const cells = (table: Locator) =>
  table
    .locator('tbody tr')
    .evaluateAll((rows) =>
      rows.map((r) => [...r.querySelectorAll('th, td')].map((c) => (c.firstChild?.textContent ?? '').trim())),
    );

async function exportReport(page: Page, testInfo: TestInfo): Promise<{ path: string; fileName: string }> {
  const view = page.getByTestId('tw-report-view');
  await view.getByTestId('tw-report-export').click();
  await expect(view.getByTestId('tw-export-status')).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  const download = page.waitForEvent('download');
  await view.getByTestId('tw-save-package').click();
  const saved = await download;
  const path = testInfo.outputPath(saved.suggestedFilename());
  await saved.saveAs(path);
  return { path, fileName: saved.suggestedFilename() };
}

/** What the outside check says of a report's package, which must have no problem. */
function checked(path: string) {
  expect(runOracle('check_package.py', [path])).toMatchObject({ ok: true, problems: [], profile: 'production-report' });
  const facts = runOracle('check_report.py', [path, fixturePath(FIELD)]) as {
    problems: string[];
    figures: number;
    workbook: string;
    title: string;
    notes: string[][];
  };
  expect(facts.problems).toEqual([]);
  return facts;
}

test('a day of the wells with its month to date, on the screen and as a workbook checked from the field’s own file', async ({
  app,
  page,
}, testInfo) => {
  const view = await openReport(app);
  const [run, exporting] = [view.getByTestId('tw-report-run'), view.getByTestId('tw-report-export')];
  await expect(exporting).toBeDisabled();
  await excludeRepeated(app);
  await run.click();

  await expect(view.getByRole('heading', { name: `${NAME}: daily report, 2026-12-05` })).toBeVisible();
  await expect(view.getByRole('alert')).toHaveCount(0);
  await expect(view.getByTestId('tw-report-result')).toContainText(
    'The days 2026-12-01 to 2026-12-05: 30 rows of 6 series.',
  );
  // The date field shows the day the report found.
  await expect(view.getByTestId('tw-report-day')).toHaveValue('2026-12-05');
  expect(await cells(view.getByTestId('tw-report-totals'))).toEqual([
    ['Hours on [h]', '114.5', '96.0', '+18.5', '560.8', '6 of 6'],
    ['Oil [bbl]', '4,570', '4,044', '+526', '22,643', '6 of 6'],
    ['Gas [Mscf]', '7,655', '6,898', '+757', '37,959', '6 of 6'],
    ['Water [bbl]', '2,374', '1,847', '+527', '11,382', '6 of 6'],
    ['THP [barg]', '44.25', '49.18', '-4.93', '45.48', '6 of 6'],
  ]);
  const wells = await cells(view.getByTestId('tw-report-by-series'));
  expect(wells.map((w) => w[0])).toEqual(['A-01', 'A-02', 'A-03', 'A-04', 'A-05', 'A-06']);
  // The well that came back on: its hours and volumes, their change, the month to date, and nothing missing.
  expect(wells[3]).toEqual([
    'A-04',
    ...['18.5', '+18.5', '80.8'],
    ...['540', '+540', '2,361'],
    ...['776', '+776', '3,387'],
    ...['515', '+515', '2,198'],
    ...['34.8', '-29.2', '39.94'],
    ...['0', '0'],
  ]);
  expect((await cells(view.getByTestId('tw-report-days')))[2]).toEqual([
    '2026-12-03',
    ...['110.3', '4,474', '7,512', '2,229', '45.48'],
    ...['6 of 6', '1'],
  ]);
  expect(await cells(view.getByTestId('tw-report-notes'))).toEqual([
    ['A-02', 'THP', '2026-12-03', 'There is no value.'],
  ]);

  const { path, fileName } = await exportReport(page, testInfo);
  expect(fileName).toMatch(new RegExp(`^${NAME} daily report 2026-12-05-e_[0-9a-f]+\\.zip$`));
  await view.getByText('12 read-back checks passed').click();
  await expect(view.getByTestId('tw-check-RB-REPORT-TOTALS').first()).toContainText(
    'The totals add up from the sheets',
  );
  const facts = checked(path);
  expect(facts).toMatchObject({
    workbook: 'daily-report-2026-12-05.xlsx',
    title: `${NAME}: daily report, 2026-12-05`,
    notes: [['A-02', 'THP', '2026-12-03', '2026-12-03', '1', 'There is no value.']],
  });
  expect(facts.figures).toBe(204);
  const xlsx = join(testInfo.outputDir, facts.workbook);
  extract(path, facts.workbook, xlsx);
  const summary = libreOfficeRoundTrip(xlsx);
  expect(summary[0]?.slice(4, 8)).toEqual(['Day', 'Day before', 'Change', 'Month to date']);
  expect(summary.slice(1).map((r) => [r[1], ...r.slice(4, 8).map(Number)])).toEqual([
    ['Hours on', 114.5, 96, 18.5, 560.8],
    ['Oil', 4570, 4044, 526, 22643],
    ['Gas', 7655, 6898, 757, 37959],
    ['Water', 2374, 1847, 527, 11382],
    ['THP', 44.25, expect.closeTo(49.1833333, 6), expect.closeTo(-4.9333333, 6), expect.closeTo(45.4793103, 6)],
  ]);

  // Saving and exporting change nothing in the project; an edit does, and the report says so.
  await app.saveProject();
  await expect(view.getByTestId('tw-report-stale')).toHaveCount(0);
  await expect(exporting).toBeEnabled();
  await page.getByRole('tab', { name: NAME, exact: true }).click();
  await app.editCell(0, 'Oil', '1260', 'Tank dipped again');
  await page.getByRole('tab', { name: `Report ${NAME}` }).click();
  await expect(view.getByTestId('tw-report-stale')).toHaveText(
    'The project has changed since this report was made. Make it again to include the change.',
  );
  await expect(exporting).toBeDisabled();
  await run.click();
  await expect(view.getByTestId('tw-report-stale')).toHaveCount(0);
  await expect(view.getByTestId('tw-report-totals')).toContainText('22,653');
  const notes = await cells(view.getByTestId('tw-report-notes'));
  expect(notes[0]?.slice(0, 3)).toEqual(['A-01', 'Oil', '2026-12-01']);
  expect(notes[0]?.[3]).toMatch(/^Changed by hand in entry \d+ of the log\.$/);
});

test('a month of the wells, from the Export centre, with the values and the columns the analyst chooses', async ({
  app,
  page,
}, testInfo) => {
  const view = await openReport(app);
  await excludeRepeated(app);
  // The Export centre leads to the report, which is where its day or month is chosen.
  await page.keyboard.press('Control+e');
  await page.getByTestId('tw-export-card-production-report').getByRole('button', { name: 'Open the report' }).click();
  await expect(view).toBeVisible();

  await view.getByTestId('tw-report-period-month').check();
  await view.getByTestId('tw-report-month').fill('2026-12');
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('heading', { name: `${NAME}: monthly report, 2026-12` })).toBeVisible();
  expect(await cells(view.getByTestId('tw-report-totals'))).toEqual([
    ['Hours on [h]', '560.8', '112.16', '—', '6 of 6'],
    ['Oil [bbl]', '22,643', '4,528.6', '—', '6 of 6'],
    ['Gas [Mscf]', '37,959', '7,591.8', '—', '6 of 6'],
    ['Water [bbl]', '11,382', '2,276.4', '—', '6 of 6'],
    ['THP [barg]', '—', '45.48', '—', '6 of 6'],
  ]);
  await expect(view.getByTestId('tw-report-days').locator('tbody tr')).toHaveCount(31);
  expect(await cells(view.getByTestId('tw-report-notes'))).toEqual([
    ['All series', '', '2026-12-06 to 2026-12-31 (26 days)', 'No series has a row.'],
    ['A-02', 'THP', '2026-12-03', 'There is no value.'],
  ]);
  const { path } = await exportReport(page, testInfo);
  const facts = checked(path);
  expect(facts.workbook).toBe('monthly-report-2026-12.xlsx');
  expect(facts.figures).toBe(805);

  // Another choice of columns and values shows the report it no longer matches until it is made.
  await view.getByRole('button', { name: 'Remove series column 1' }).click();
  await expect(view.getByText('Every row is of one series.')).toBeVisible();
  await expect(view.getByTestId('tw-report-stale')).toHaveText(
    'This report was made with other settings. Make it again to use those above.',
  );
  await expect(view.getByTestId('tw-report-export')).toBeDisabled();
  await view.getByTestId('tw-report-add-series').click();
  await expect(view.getByTestId('tw-report-series-0').locator('option:checked')).toHaveText('Well');
  await expect(view.getByTestId('tw-report-stale')).toHaveCount(0);
  for (const left of [4, 3, 2]) await view.getByRole('button', { name: `Remove value ${left + 1}` }).click();
  await view.getByTestId('tw-report-value-1-as').selectOption('mean');
  await view.getByTestId('tw-report-period-day').check();
  await view.getByTestId('tw-report-day').fill('2026-12-03');
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('heading', { name: `${NAME}: daily report, 2026-12-03` })).toBeVisible();
  expect(await cells(view.getByTestId('tw-report-totals'))).toEqual([
    ['Hours on [h]', '110.3', '120.0', '-9.7', '350.3', '6 of 6'],
    ['Oil [bbl]', '745.7', '794.8', '-49.2', '779.4', '6 of 6'],
  ]);
  // A day without a row is refused, and the last report made stays.
  await view.getByTestId('tw-report-day').fill('2026-12-09');
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('alert')).toContainText('2026-12-09');
  await expect(view.getByRole('heading', { name: `${NAME}: daily report, 2026-12-03` })).toBeVisible();
});

test('every project has its own reports and packages, and a Reviewer may make a report but not export it', async ({
  app,
  page,
}) => {
  const day = (oil: number) => `Well,Day,Oil (bbl)\nW-1,2026-03-01,${oil}\nW-2,2026-03-01,20`;
  const view = page.getByTestId('tw-report-view');
  await app.open();
  await app.importText('north.csv', day(100));
  await app.menu('Reports', 'Daily or monthly report…');
  await expect(view.getByTestId('tw-report-totals')).toContainText('120');
  await app.exportProfile('csv');

  // The new project's dataset has the first one's ID, and shows neither its report nor its package.
  await app.menu('File', 'New project…');
  const created = page.getByRole('dialog');
  await created.getByRole('textbox').first().fill('South');
  await created.getByRole('button', { name: 'Create' }).click();
  await expect(created).toBeHidden();
  await app.importText('south.csv', day(200));
  await page.keyboard.press('Control+e');
  const card = page.getByTestId('tw-export-card-csv');
  await expect(card.getByTestId('tw-export-status')).toHaveAttribute('data-state', 'idle');
  await expect(card.getByTestId('tw-save-package')).toHaveCount(0);
  await app.menu('Reports', 'Daily or monthly report…');
  await expect(view.getByRole('heading', { name: 'south: daily report, 2026-03-01' })).toBeVisible();
  await expect(view.getByTestId('tw-report-totals')).toContainText('220');
  await expect(view.getByTestId('tw-report-export')).toBeEnabled();

  await app.menu('File', 'Switch profile…');
  const profile = page.getByTestId('tw-profile-dialog');
  await profile.getByRole('radio', { name: 'A new profile' }).check();
  await profile.getByTestId('tw-profile-name').fill('Jane');
  await profile.getByTestId('tw-profile-role').selectOption('Reviewer');
  await profile.getByRole('button', { name: 'Switch' }).click();
  await expect(page.getByTestId('tw-status-user')).toHaveText('Jane · Reviewer');
  await expect(view.getByTestId('tw-report-export')).toBeDisabled();
  await view.getByTestId('tw-report-period-month').check();
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('heading', { name: 'south: monthly report, 2026-03' })).toBeVisible();
});

test('a dataset without a date, or without a number, says why it has no report', async ({ app, page }) => {
  const view = page.getByTestId('tw-report-view');
  await app.open();
  await app.importText('tanks.csv', 'Tank,Oil (bbl)\nT-1,100\nT-2,200');
  await app.menu('Reports', 'Daily or monthly report…');
  await expect(view).toContainText('The output has no date column that says which day each row is of.');
  await app.importText('remarks.csv', 'Day,Remark\n2026-03-01,Calm\n2026-03-02,Storm');
  await app.menu('Reports', 'Daily or monthly report…');
  await expect(view).toContainText('The output has no number column to report.');
  await expect(view.getByTestId('tw-report-run')).toHaveCount(0);
});
