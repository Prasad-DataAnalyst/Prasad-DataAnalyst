import { expect, test } from './fixtures';
import { expectAllChecksPassed, expectOracleAgrees } from './export-shared';

test('a PDF report passes every check and two independent PDF readers agree with it', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  const card = page.getByTestId('tw-export-card-pdf');
  await page.keyboard.press('Control+e');
  await expect(card).toContainText('Report for reading and sign-off (PDF)');
  await expect(card).toContainText('Any PDF reader · Web browsers · Printers');
  const { path, fileName } = await app.exportProfile('pdf');
  expect(fileName).toMatch(/\.zip$/);
  await expectAllChecksPassed(page, 'pdf');
  const facts = expectOracleAgrees(path, 'check_pdf.py') as {
    pages: number;
    poppler_pages: number;
    version: string;
    page_size: string;
    title: string;
    poppler_title: string;
    author: string;
    names_dataset: boolean;
    data_digest: boolean;
    manifestColumns: unknown[];
  };
  expect(facts.pages).toBeGreaterThanOrEqual(1);
  expect(facts.poppler_pages).toBe(facts.pages);
  expect(facts.version).toBe('1.7');
  expect(facts.page_size).toContain('(A4)');
  expect(facts.title).toBe(facts.poppler_title);
  expect(facts.title).toMatch(/^Data report: /);
  expect(facts.author).toContain('Prasad');
  expect(facts.names_dataset).toBe(true);
  expect(facts.data_digest).toBe(true);
});
