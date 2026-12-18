/**
 * Daily reports (SAD decision D-48): a workbook with one sheet per day, each holding the same
 * table, is read as one dataset with each row's report date, and each table's totals row is left
 * out. The import preview can read one sheet alone and keep the totals rows; the choices are
 * logged with their reason.
 */
import { expect, test } from './fixtures';

test('a month of daily reports reads as one dataset, dated, without its totals rows', async ({ app, page }) => {
  await app.open();
  await app.importFixture('xlsx_daily_reports_month.xlsx', { acceptPreview: false });
  await expect(page.getByTestId('tw-detection-sheets')).toContainText('01, 02, 03, 04, 05');
  await expect(page.getByTestId('tw-detection-sheets')).toContainText(
    '"06", "07" hold the table without two rows of data and are not read.',
  );
  await expect(page.getByTestId('tw-detection-reportDate')).toContainText('C2');
  await expect(page.getByTestId('tw-detection-totals')).toContainText('left out');
  await expect(page.getByTestId('tw-import-option-sheets')).toBeChecked();
  await expect(page.getByTestId('tw-import-option-totals')).toBeChecked();
  const head = page.getByTestId('tw-preview-grid').locator('thead th');
  await expect(head).toHaveCount(8);
  await expect(head.last()).toHaveText('Report date');

  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  // Each day's six wells, the fifth day's A-03 twice; no totals row among them.
  await expect(await app.cell(0, 'Report date')).toContainText('2026-12-01');
  await expect(await app.cell(6, 'Report date')).toContainText('2026-12-02');
  await expect(await app.cell(30, 'Report date')).toContainText('2026-12-05');
  await expect(await app.cell(30, 'Well')).toHaveText('A-06');
  await expect(page.getByTestId('tw-cell-31-c0')).toHaveCount(0);
  await expect(page.getByText('5 sheets read as one, 01 to 05')).toBeVisible();

  // The fourth day's table starts a row lower: its first well is on row 7 of sheet 04.
  await (await app.cell(18, 'Oil')).click();
  await expect(page.getByTestId('tw-lineage')).toContainText("'04'!D7");
  await (await app.cell(18, 'Report date')).click();
  await expect(page.getByTestId('tw-lineage')).toContainText("'04'!C2");

  // The duplicated A-03 report on the fifth day is found across the stacked rows.
  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  await expect(page.getByTestId('tw-issues-panel').locator('tr[data-rule="TW-DQ-003"]')).toHaveCount(1);
});

test('one sheet alone with its totals row, the choices logged with their reason', async ({ app, page }) => {
  await app.open();
  await app.importFixture('xlsx_daily_reports_month.xlsx', { acceptPreview: false });
  const grid = page.getByTestId('tw-preview-grid');
  await page.getByTestId('tw-import-option-sheets').uncheck();
  await expect(grid.locator('thead th')).toHaveCount(7);
  await expect(grid.locator('tbody tr')).toHaveCount(6);
  await page.getByTestId('tw-import-option-totals').uncheck();
  await expect(grid.locator('tbody tr')).toHaveCount(7);
  await expect(grid.locator('tbody tr').last()).toContainText('Total');
  await expect(page.getByTestId('tw-detection-totals')).toContainText('kept');

  await page.getByTestId('tw-import-button').click();
  await app.giveReason('Only the first day is checked here');
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  await expect(await app.cell(6, 'Well')).toHaveText('Total');
  await page.getByRole('tab', { name: 'Log' }).click();
  const rows = page.locator('tr[data-action="detection.override"]');
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: 'leave-out → keep' })).toHaveCount(1);
  await expect(rows.filter({ hasText: '"05"] → empty' })).toHaveCount(1);
});

test('another sheet chosen in the preview keeps the month read as one', async ({ app, page }) => {
  await app.open();
  await app.importFixture('xlsx_daily_reports_month.xlsx', { acceptPreview: false });
  const grid = page.getByTestId('tw-preview-grid');
  await page.getByTestId('tw-import-option-sheet').selectOption('Summary');
  await expect(grid.locator('thead th')).toHaveCount(5);
  await expect(page.getByTestId('tw-import-option-sheets')).toHaveCount(0);
  await page.getByTestId('tw-import-option-sheet').selectOption('03');
  await expect(grid.locator('thead th')).toHaveCount(8);
  await expect(page.getByTestId('tw-import-option-sheets')).toBeChecked();
  await expect(grid.locator('tbody tr')).toHaveCount(31);
});
