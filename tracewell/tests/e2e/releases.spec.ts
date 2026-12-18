/**
 * The built-in rule packs released side by side (SAD decision D-47): a new project runs the latest
 * releases, whose clock-change check flags a log kept in local clock time, and a project saved
 * before D-47 runs the first ones until an Analyst moves it to the latest, with a reason the log
 * keeps.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { runnerImport } from 'vite';
import { twAliases } from '../../vite.config';
import { expect, test } from './fixtures';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HELPER = fileURLToPath(new URL('../conformance/releases.ts', import.meta.url));

/** The project at `path` as a version of Tracewell before D-47 saved it, written to `to`. */
async function savedBeforeD47(path: string, to: string): Promise<void> {
  const { module } = await runnerImport<typeof import('../conformance/releases')>(HELPER, {
    root: ROOT,
    configFile: false,
    logLevel: 'silent',
    resolve: { alias: twAliases(ROOT) },
  });
  writeFileSync(to, module.beforeD47(readFileSync(path)));
}

const UPDATE = 'Update built-in rule-packs…';

async function updateCommand(page: Page) {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Data', exact: true }).click();
  return page.getByRole('menu', { name: 'Data' }).getByRole('menuitem', { name: UPDATE });
}

test('a new project runs the latest releases, whose clock-change check flags a log kept in local clock time', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_scada_local_clock.csv');
  await expect(page.getByTestId('tw-status-rules')).toHaveText('Rules generic-dq 0.2.0, system 0.2.0');
  await expect(await updateCommand(page)).toBeDisabled();
  await page.keyboard.press('Escape');

  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  const panel = page.getByTestId('tw-issues-panel');
  // FT-101 skips 01:00 as the clocks go forward; FT-102 shows it twice as they go back.
  const clock = panel.locator('tr[data-rule="TW-TIME-008"]');
  await expect(clock).toHaveCount(1);
  await expect(clock).toContainText(
    '2 rows follow times in Timestamp that skip or repeat as clocks change between UTC+00:00 and UTC+01:00.',
  );
  await expect(clock.locator('td.tw-num').first()).toHaveText('2');
  // The repeated hour is also two readings at one time of one meter.
  await expect(panel.locator('tr[data-rule="TW-TIME-001"]')).toHaveCount(1);
});

test('a project saved before D-47 runs the first releases until an Analyst moves it to the latest', async ({
  app,
  page,
}, testInfo) => {
  await app.open();
  await app.importFixture('csv_scada_local_clock.csv');
  const { path } = await app.saveProject();
  const old = testInfo.outputPath('before-d47.twp');
  await savedBeforeD47(path, old);

  await app.openProject(old);
  const report = page.getByTestId('tw-open-report');
  await expect(report).toContainText('verified');
  await report.getByRole('button', { name: 'Close' }).click();
  const rules = page.getByTestId('tw-status-rules');
  await expect(rules).toHaveText('Rules generic-dq 0.1.0, system 0.1.0 (newer releases available)');
  await expect(rules).toHaveAttribute(
    'title',
    'Newer releases this version carries: generic-dq 0.2.0, system 0.2.0. Data › Update built-in rule-packs… moves the project to them.',
  );
  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  const panel = page.getByTestId('tw-issues-panel');
  await expect(panel.locator('tr[data-rule="TW-TIME-001"]')).toHaveCount(1);
  await expect(panel.locator('tr[data-rule="TW-TIME-008"]')).toHaveCount(0);

  await (await updateCommand(page)).click();
  await app.giveReason('Adopt the clock-change check');
  await expect(rules).toHaveText('Rules generic-dq 0.2.0, system 0.2.0');
  await expect(page.getByText('Built-in rule-packs updated').first()).toBeVisible();
  await expect(await updateCommand(page)).toBeDisabled();
  await page.keyboard.press('Escape');

  // The update checks nothing again; the next check run runs the new release.
  await app.runChecks();
  await page.getByRole('tab', { name: 'Issues' }).click();
  await expect(panel.locator('tr[data-rule="TW-TIME-008"]')).toHaveCount(1);
});
