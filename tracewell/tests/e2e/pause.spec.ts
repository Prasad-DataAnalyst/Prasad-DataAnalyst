/**
 * Pausing a long job (NFR-05, decision D-33), in both editions: the Jobs panel pauses an import
 * and lets it go on, the project is held meanwhile, and a paused import that is cancelled adds
 * nothing.
 */
import { writeFileSync } from 'node:fs';
import { chooseFile, expect, test } from './fixtures';

/** A synthetic daily production file of `rows` rows (deterministic, no randomness). */
function rates(rows: number): Buffer {
  const lines = ['well_id,date,Oil (bbl/d),Gas (Mscf/d),Pressure (psia)'];
  for (let i = 0; i < rows; i++) {
    const day = new Date(Date.UTC(2020, 0, 1) + (i % 2000) * 86_400_000).toISOString().slice(0, 10);
    lines.push(
      `W-${String(i % 500).padStart(3, '0')},${day},${(1000 + (i % 977) * 0.5).toFixed(1)},${(2000 + (i % 613)).toFixed(1)},${(1500 + (i % 389) * 0.25).toFixed(2)}`,
    );
  }
  return Buffer.from(`${lines.join('\n')}\n`);
}

test('a long import pauses and goes on from the Jobs panel, holding the project meanwhile; one cancelled while paused adds nothing', async ({
  app,
  engine,
  page,
}, testInfo) => {
  test.setTimeout(300_000);
  // Long enough to press Pause while it runs: the native engine reads a million rows in about a second.
  const rows = engine === 'native' ? 1_500_000 : 200_000;
  const path = testInfo.outputPath('long_rates.csv');
  writeFileSync(path, rates(rows));
  await app.open();
  await page.getByRole('tab', { name: 'Jobs', exact: true }).click();
  const jobs = page.getByTestId('tw-jobs');
  // The newest job is listed first.
  const job = jobs.locator('tbody tr').first();
  const announcer = page.getByTestId('tw-announcer');

  await chooseFile(page, 'Control+i', path);
  await expect(page.getByTestId('tw-import-view')).toBeVisible();
  await page.getByTestId('tw-import-button').click();
  await jobs.getByTestId('tw-pause-job').click();
  await expect(job).toHaveAttribute('data-state', 'paused');
  await expect(job.locator('.tw-job')).toHaveText('paused');
  await expect(announcer).toHaveText(/: paused\.$/);
  // While it is paused nothing else changes the project: saving is refused, saying why.
  await page.keyboard.press('Control+s');
  const banner = page.locator('.tw-error-banner');
  await expect(banner.locator('strong')).toHaveText(
    'A paused job holds the project: nothing else can change it or start until that job is resumed or cancelled.',
  );
  await expect(banner.locator('strong + div')).toHaveText(
    'Resume or cancel the paused job in the Jobs panel, then try again.',
  );
  await banner.getByRole('button', { name: 'Dismiss message' }).click();
  // Resumed, it goes on to the end and imports every row.
  await job.getByTestId('tw-resume-job').click();
  await expect(job).toHaveAttribute('data-state', 'done', { timeout: 240_000 });
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  const count = `${rows.toLocaleString('en-US')} rows`;
  await expect(page.getByRole('status', { name: 'Status' })).toContainText(count);

  // The same file again, paused and then cancelled: it ends as cancelled and adds nothing.
  await chooseFile(page, 'Control+i', path);
  await expect(page.getByTestId('tw-import-view')).toBeVisible();
  await page.getByTestId('tw-import-button').click();
  await jobs.getByTestId('tw-pause-job').click();
  await expect(job).toHaveAttribute('data-state', 'paused');
  await job.getByRole('button', { name: 'Cancel' }).click();
  await expect(job).toHaveAttribute('data-state', 'cancelled');
  await expect(announcer).toHaveText(/: cancelled\.$/);
  await expect(jobs.locator('tbody tr')).toHaveCount(2);
  await expect(page.getByRole('status', { name: 'Status' })).toContainText(count);
  // Once no job is paused, changes are taken again.
  const download = page.waitForEvent('download', { timeout: 120_000 });
  await page.keyboard.press('Control+s');
  await download;
  await expect(jobs.locator('tbody tr')).toHaveCount(3);
  await expect(job).toHaveAttribute('data-state', 'done');
  await expect(page.getByText('A paused job holds the project', { exact: false })).toHaveCount(0);
});
