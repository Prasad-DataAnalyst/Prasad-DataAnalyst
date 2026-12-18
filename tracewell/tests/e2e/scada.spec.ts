/**
 * SCADA exports read as their engineers read them (SAD decision D-49): times written as Unix
 * seconds or milliseconds are read as instants in UTC, and a column of OPC qualities, codes or
 * status names, is each row's quality, which the checks of generic-dq 0.3.0 read.
 */
import { expect, test } from './fixtures';

test('Unix milliseconds and OPC DA quality codes: times in UTC, bad and uncertain readings flagged', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_scada_unix_ms_opc_quality.csv', { acceptPreview: false });
  await expect(page.getByTestId('tw-import-column-c0-role')).toHaveValue('id');
  await expect(page.getByTestId('tw-import-column-c1-type')).toHaveValue('datetime');
  await expect(page.getByTestId('tw-import-column-c1-role')).toHaveValue('time');
  await expect(page.getByTestId('tw-import-column-c3-type')).toHaveValue('integer');
  await expect(page.getByTestId('tw-import-column-c3-role')).toHaveValue('quality');
  const assumptions = page.getByRole('region', { name: 'Assumptions and notes' });
  await expect(assumptions).toContainText(
    'Whole numbers in a time-named column are read as milliseconds since 1970-01-01 00:00 UTC (Unix time)',
  );

  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  await expect(await app.cell(0, 't_stamp')).toContainText('2026-07-01');

  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  const panel = page.getByTestId('tw-issues-panel');
  // PT-301 lost its link for two readings; its operator's override is a good reading.
  const bad = panel.locator('tr[data-rule="TW-DQ-008"]');
  await expect(bad).toContainText(
    '2 rows have a quality in Quality that marks their reading bad: 24 (Bad: Comm Failure)',
  );
  await expect(bad.locator('td.tw-num').first()).toHaveText('2');
  const uncertain = panel.locator('tr[data-rule="TW-DQ-009"]');
  await expect(uncertain).toContainText(
    '2 rows have a quality in Quality that marks their reading uncertain: 68 (Uncertain: Last Usable Value)',
  );
  await expect(uncertain.locator('td.tw-num').first()).toHaveText('2');

  // The second reading the link lost, corrected from the station's log: one bad reading is left.
  await app.editCell(14, 'Quality', '192', 'Station log: the link was back by 00:07');
  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  await expect(bad).toContainText('1 rows have a quality in Quality that marks their reading bad');
  await expect(bad.locator('td.tw-num').first()).toHaveText('1');
});

test('Unix seconds and OPC UA status names: the meter as the series key, bad and uncertain readings flagged', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_scada_unix_s_status_words.csv', { acceptPreview: false });
  await expect(page.getByTestId('tw-import-column-c0-type')).toHaveValue('datetime');
  await expect(page.getByTestId('tw-import-column-c1-role')).toHaveValue('id');
  await expect(page.getByTestId('tw-import-column-c4-type')).toHaveValue('string');
  await expect(page.getByTestId('tw-import-column-c4-role')).toHaveValue('quality');
  await expect(page.getByRole('region', { name: 'Assumptions and notes' })).toContainText(
    'Whole numbers in a time-named column are read as seconds since 1970-01-01 00:00 UTC (Unix time)',
  );

  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  await expect(await app.cell(0, 'epoch')).toContainText('2026-07-01');
  // M-101 did not answer at 04:00: no values, and its status says why.
  await expect(await app.cell(8, 'Flow')).toHaveClass(/tw-cell-null/);
  await expect(await app.cell(8, 'Status')).toHaveText('BadCommunicationError');

  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  const panel = page.getByTestId('tw-issues-panel');
  await expect(panel.locator('tr[data-rule="TW-DQ-008"]')).toContainText(
    '2 rows have a quality in Status that marks their reading bad: BadCommunicationError, BadSensorFailure',
  );
  await expect(panel.locator('tr[data-rule="TW-DQ-009"]')).toContainText(
    '1 rows have a quality in Status that marks their reading uncertain: UncertainLastUsableValue',
  );
  // Each meter is a series of its own, so their shared times are not duplicates.
  await expect(panel.locator('tr[data-rule="TW-TIME-001"]')).toHaveCount(0);
  await expect(panel.locator('tr[data-rule="TW-DQ-003"]')).toHaveCount(0);
});
