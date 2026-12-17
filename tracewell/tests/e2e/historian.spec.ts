/**
 * A historian's exports read as its engineers read them (SAD decision D-46): the PI System's
 * '17-Dec-26 00:00:00' times, the digital states it writes where a reading failed, and the tag
 * that names each series of a long export, so the time checks look at one tag at a time.
 */
import { expect, test } from './fixtures';

test('a long export: month-name times, states as no value, and the tag as the series key', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_historian_pi_long.csv', { acceptPreview: false });
  await expect(page.getByTestId('tw-import-column-c0-role')).toHaveValue('id');
  await expect(page.getByTestId('tw-import-column-c1-type')).toHaveValue('datetime');
  await expect(page.getByTestId('tw-import-column-c2-type')).toHaveValue('number');
  await expect(page.getByTestId('tw-import-column-c2-nullMarkers')).toHaveValue('I/O Timeout, Shutdown, Bad, Scan Off');
  const assumptions = page.getByRole('region', { name: 'Assumptions and notes' });
  await expect(assumptions).toContainText(
    'The name suggests a series and its values repeat beside the times in Timestamp.',
  );
  await expect(assumptions).toContainText('d-mon-y');
  await expect(assumptions).toContainText('Years written with two digits are read as 1969 to 2068');

  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  await expect(await app.cell(0, 'Timestamp')).toContainText('2026-12-17');
  // 'I/O Timeout' at 05:00 of FIC-101.PV: no value.
  await expect(await app.cell(5, 'Value')).toHaveClass(/tw-cell-null/);

  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  const panel = page.getByTestId('tw-issues-panel');
  // Each tag is a series of its own: the pressure tag's five missing hours are one gap, and the
  // three tags' shared times are not duplicates.
  const gap = panel.locator('tr[data-rule="TW-TIME-003"]');
  await expect(gap).toHaveCount(1);
  await expect(gap.locator('td.tw-num').first()).toHaveText('1');
  await expect(panel.locator('tr[data-rule="TW-TIME-001"]')).toHaveCount(0);
  await expect(panel.locator('tr[data-rule="TW-DQ-003"]')).toHaveCount(0);
  await expect(panel.locator('tr[data-rule="TW-DQ-006"]')).toContainText(
    '5 values in Value were placeholder text or numbers (I/O Timeout, Shutdown, Bad, …)',
  );
});

test('a wide export: states among readings are no value, a column of states alone stays text', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_historian_pi_wide.csv', { acceptPreview: false });
  await expect(page.getByTestId('tw-import-column-c1-type')).toHaveValue('number');
  await expect(page.getByTestId('tw-import-column-c1-nullMarkers')).toHaveValue('I/O Timeout');
  await expect(page.getByTestId('tw-import-column-c3-nullMarkers')).toHaveValue('Bad, Comm Fail');
  await expect(page.getByTestId('tw-import-column-c5-type')).toHaveValue('string');
  await expect(page.getByTestId('tw-import-column-c5-nullMarkers')).toHaveValue('');
  // No column names a series, so nothing is assumed about one.
  for (const c of ['c1', 'c2', 'c3', 'c4', 'c5'])
    await expect(page.getByTestId(`tw-import-column-${c}-role`)).not.toHaveValue('id');
});
