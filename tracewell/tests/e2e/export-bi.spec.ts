import { expect, test } from './fixtures';
import { expectAllChecksPassed, expectOracleAgrees } from './export-shared';

test('a Power BI and Tableau package passes every check and the oracle', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  const { path } = await app.exportProfile('bi');
  await expectAllChecksPassed(page, 'bi');
  const card = page.getByTestId('tw-export-card-bi');
  await expect(card.getByTestId('tw-check-RB-BI-FIELDS').first()).toContainText('field list');
  await expect(card.getByTestId('tw-check-RB-BI-SCRIPT').first()).toContainText('Power Query script');
  const facts = expectOracleAgrees(path, 'check_bi.py') as {
    bom: { data: boolean; fields: boolean; script: boolean };
    crlf: boolean;
    rows: number;
    manifestRows: number;
    header: string[];
    roles: Record<string, string>;
    scriptTypes: string[];
    problems: string[];
  };
  // SAD section 10.1: every file with a byte-order mark; headers "Name (unit)"; decimal numbers
  // with a point and never an exponent, date-times in UTC without an offset.
  expect(facts.problems).toEqual([]);
  expect(facts.bom).toEqual({ data: true, fields: true, script: true });
  expect(facts.crlf).toBe(true);
  expect(facts.rows).toBe(facts.manifestRows);
  expect(facts.header).toContain('Pressure (psia)');
  expect(facts.roles).toEqual({ latitude: 'Latitude', longitude: 'Longitude' });
  expect(facts.scriptTypes).toContain('type number');
});
