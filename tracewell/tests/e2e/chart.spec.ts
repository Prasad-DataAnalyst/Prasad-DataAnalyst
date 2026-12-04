/**
 * The chart view (FR-MAP-01, UI-05, SAD decision D-31), in both editions: number columns against a
 * date in panels of their own, a missing number breaking the line, the keyboard cursor read out, a
 * point selecting its row in the grid and a row selected in the grid marked on the chart, a range
 * typed, dragged or zoomed, a filter step made from it, and a long file drawn from the points kept.
 */
import { writeFileSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';
import { chooseFile, expect, test, type AppDriver } from './fixtures';

const DAILY = [
  'well,day,rate (m3/d),pressure (bar)',
  'W1,2026-01-01,120,210.5',
  'W1,2026-01-02,124,209.8',
  'W1,2026-01-03,131,',
  'W1,2026-01-04,128,208.1',
  'W1,2026-01-05,135,207.6',
  'W1,2026-01-06,140,207',
  'W1,2026-01-07,138,206.2',
  'W1,2026-01-08,142,205.9',
  'W1,2026-01-09,147,205.1',
  'W1,2026-01-10,151,204.4',
].join('\n');

const DAY = (d: number) => Date.UTC(2026, 0, d);

/** The chart's left margin and the inset of its points, as ChartView draws them. */
const LEFT = 68;
const RIGHT = 16;
const INSET = 6;

async function importText(app: AppDriver, page: Page, testInfo: TestInfo, name: string, text: string) {
  await app.open();
  const path = testInfo.outputPath(name);
  writeFileSync(path, `${text}\n`);
  await chooseFile(page, 'Control+i', path);
  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible({ timeout: 60_000 });
}

test('columns against a date: a gap breaks the line, the cursor is read out, a point selects its row, a typed range becomes a filter', async ({
  app,
  page,
}, testInfo) => {
  await importText(app, page, testInfo, 'daily.csv', DAILY);
  const [rate, pressure] = [await app.columnId('rate'), await app.columnId('pressure')];

  await app.menu('View', 'Chart');
  const status = page.getByTestId('tw-chart-status');
  await expect(status).toHaveText('daily · 10 of 10 rows charted');
  const plot = page.getByTestId('tw-chart-plot');
  await expect(plot).toHaveAttribute('data-repeats', 'false');
  await expect(plot).toHaveAttribute('data-decimated', 'false');
  const ratePanel = page.getByTestId(`tw-chart-panel-${rate}`);
  const pressurePanel = page.getByTestId(`tw-chart-panel-${pressure}`);
  await expect(ratePanel).toHaveAttribute('data-points', '10');
  await expect(ratePanel.getByRole('heading')).toHaveText('rate (m3/d)');
  // The missing pressure is counted, and the line breaks there: two runs, no dot.
  await expect(pressurePanel).toHaveAttribute('data-points', '9');
  await expect(pressurePanel.getByRole('heading')).toHaveText('pressure (bar) · 1 missing');
  await expect(pressurePanel.locator('.tw-chart-line')).toHaveAttribute('d', /^M[^M]+M[^M]+$/);
  await expect(ratePanel.locator('.tw-chart-line')).toHaveAttribute('d', /^M[^M]+$/);
  await expect(pressurePanel.getByRole('img')).toHaveAccessibleName(
    'pressure (bar) by day: 9 points from 204.4 to 210.5',
  );

  // The keyboard moves the cursor from point to point and between panels, each panel taking the
  // focus in turn, and reads each value out.
  const readout = page.getByTestId('tw-chart-readout');
  await ratePanel.focus();
  await page.keyboard.press('ArrowRight');
  await expect(readout).toHaveText('rate: 120 m3/d at 2026-01-01');
  await page.keyboard.press('End');
  await expect(readout).toHaveText('rate: 151 m3/d at 2026-01-10');
  await page.keyboard.press('ArrowDown');
  await expect(readout).toHaveText('pressure: 204.4 bar at 2026-01-10');
  await expect(plot).toHaveAttribute('data-cursor', '1:8');
  await expect(pressurePanel).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(readout).toHaveText('pressure: 205.1 bar at 2026-01-09');
  await page.keyboard.press('ArrowUp');
  await expect(readout).toHaveText('rate: 147 m3/d at 2026-01-09');
  await expect(ratePanel).toBeFocused();

  // Enter selects that row's cell: the properties panel shows where it came from, the chart marks
  // the row, and the grid has moved to it.
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tw-properties')).toContainText('daily.csvline 10, field 3');
  await expect(plot).toHaveAttribute('data-marked', '8');
  await expect(page.locator('.tw-chart-mark circle')).toHaveCount(2);
  await page.locator('[role="tab"][id^="tab-data-"]').click();
  await expect(page.getByTestId(`tw-cell-8-${rate}`)).toHaveAttribute('aria-selected', 'true');

  // A row selected in the grid is marked on every panel; with no pressure, only its rule is drawn there.
  await (await app.cell(2, 'pressure')).click();
  await page.locator('[role="tab"][id^="tab-chart-"]').click();
  await expect(plot).toHaveAttribute('data-marked', '2');
  await expect(ratePanel.locator('.tw-chart-mark circle')).toHaveCount(1);
  await expect(pressurePanel.locator('.tw-chart-mark line')).toHaveCount(1);
  await expect(pressurePanel.locator('.tw-chart-mark circle')).toHaveCount(0);

  // A column left out of the chart loses its panel; the list of columns closes on Escape.
  const picker = page.getByTestId('tw-chart-columns');
  await picker.locator('summary').click();
  await page.getByTestId(`tw-chart-column-${pressure}`).uncheck();
  await expect(pressurePanel).toHaveCount(0);
  await expect(page.getByTestId(`tw-chart-column-${rate}`)).toBeDisabled();
  await page.getByTestId(`tw-chart-column-${pressure}`).check();
  await expect(pressurePanel).toHaveAttribute('data-points', '9');
  await page.keyboard.press('Escape');
  await expect(picker).not.toHaveAttribute('open');
  await expect(picker.locator('summary')).toBeFocused();

  // A range typed in the From and To fields, the alternative to dragging.
  await page.getByTestId('tw-chart-from').fill('2026-01-03');
  await page.getByTestId('tw-chart-to').fill('2026-01-06');
  await page.getByTestId('tw-chart-to').press('Enter');
  await expect(plot).toHaveAttribute('data-range', `${DAY(3)},${DAY(6)}`);
  await expect(status).toHaveText('daily · 4 of 10 rows charted');
  await expect(ratePanel).toHaveAttribute('data-points', '4');
  await expect(pressurePanel).toHaveAttribute('data-points', '3');
  // An end that is no date is refused, with what to write.
  await page.getByTestId('tw-chart-from').fill('3 January');
  await page.getByTestId('tw-chart-from').press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: 'Write each end as YYYY-MM-DD' })).toBeVisible();
  await expect(plot).toHaveAttribute('data-range', `${DAY(3)},${DAY(6)}`);
  await page.getByTestId('tw-chart-from').fill('2026-01-03');
  await page.getByTestId('tw-chart-from').press('Enter');

  // Filter to range… previews the step, asks for a reason, and shows the output it makes.
  await page.getByTestId('tw-chart-filter').click();
  const area = page.getByTestId('tw-chart-area');
  await expect(area).toContainText('day is between 2026-01-03 and 2026-01-06');
  await expect(area).toContainText('4 of 10 rows kept');
  await area.getByTestId('tw-chart-area-apply').click();
  await app.giveReason('The days of the step-rate test');
  await expect(area).toBeHidden();
  await expect(page.getByTestId('tw-chart-stage').getByRole('radio', { name: 'Output' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(status).toHaveText('daily · 4 of 4 rows charted');
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action="step.apply"]')).toContainText('day is between');
});

test('the pointer: hovering reads the nearest point, a click selects its row, a drag narrows the range', async ({
  app,
  page,
}, testInfo) => {
  await importText(app, page, testInfo, 'daily.csv', DAILY);
  const rate = await app.columnId('rate');
  await app.menu('View', 'Chart');
  const plot = page.getByTestId('tw-chart-plot');
  const panel = page.getByTestId(`tw-chart-panel-${rate}`);
  await expect(panel).toHaveAttribute('data-points', '10');
  const svg = panel.getByRole('img');
  const box = (await svg.boundingBox()) as { x: number; y: number; width: number; height: number };
  const first = box.x + LEFT + INSET;
  const last = box.x + box.width - RIGHT - INSET;
  const middle = box.y + 60;

  await page.mouse.move(last - 2, middle);
  await expect(page.getByTestId('tw-chart-readout')).toHaveText('rate: 151 m3/d at 2026-01-10');
  await page.mouse.click(first + 1, middle);
  await expect(page.getByTestId('tw-properties')).toContainText('daily.csvline 2, field 3');
  await expect(plot).toHaveAttribute('data-marked', '0');

  // A drag over the middle of the panel keeps the whole days inside it.
  await page.mouse.move(first + (last - first) * 0.3, middle);
  await page.mouse.down();
  await page.mouse.move(first + (last - first) * 0.7, middle, { steps: 5 });
  await page.mouse.up();
  await expect(plot).not.toHaveAttribute('data-range', '');
  const [from, to] = ((await plot.getAttribute('data-range')) ?? '').split(',').map(Number) as [number, number];
  expect(from).toBeGreaterThan(DAY(1));
  expect(to).toBeLessThan(DAY(10));
  expect((to - from) % 86_400_000).toBe(0);
  const kept = (to - from) / 86_400_000 + 1;
  await expect(page.getByTestId('tw-chart-status')).toHaveText(`daily · ${kept} of 10 rows charted`);
  await expect(page.getByTestId('tw-chart-from')).toHaveValue(new Date(from).toISOString().slice(0, 10));
  // The row marked before is now outside the range, so it is not drawn.
  await expect(plot).toHaveAttribute('data-marked', '');

  // Zoom out widens the range; Whole range shows every row again.
  await page.getByTestId('tw-chart-zoom-out').click();
  await expect(plot).not.toHaveAttribute('data-range', `${from},${to}`);
  await page.getByTestId('tw-chart-whole').click();
  await expect(plot).toHaveAttribute('data-range', '');
  await expect(page.getByTestId('tw-chart-status')).toHaveText('daily · 10 of 10 rows charted');
  await expect(page.getByTestId('tw-chart-filter')).toBeDisabled();
});

test('a long series is drawn from the points kept in each pixel column, and zooming in shows more of them', async ({
  app,
  page,
}, testInfo) => {
  const lines = ['asset,when,pressure (bar)'];
  const start = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 20_000; i++) {
    const when = new Date(start + i * 60_000).toISOString().replace('.000Z', 'Z');
    lines.push(`P-101,${when},${(30 + 2 * Math.sin(i / 300) + (i % 7) * 0.01).toFixed(2)}`);
  }
  await importText(app, page, testInfo, 'minutes.csv', lines.join('\n'));
  const [when, pressure] = [await app.columnId('when'), await app.columnId('pressure')];
  await app.menu('View', 'Chart');
  const plot = page.getByTestId('tw-chart-plot');
  const status = page.getByTestId('tw-chart-status');
  await expect(status).toHaveText(
    "minutes · 20,000 of 20,000 rows charted · each pixel column shows its range's first, last, least and greatest values",
  );
  await expect(plot).toHaveAttribute('data-decimated', 'true');
  const panel = page.getByTestId(`tw-chart-panel-${pressure}`);
  const drawn = Number(await panel.getAttribute('data-points'));
  expect(drawn).toBeGreaterThan(100);
  expect(drawn).toBeLessThan(20_000);
  await expect(page.getByTestId('tw-chart-x')).toHaveValue(when);
  await expect(page.locator('.tw-chart-x-title')).toHaveText('when (UTC)');

  // + zooms in around the cursor, which stays on its point; the summary table lists what is drawn.
  await panel.focus();
  await page.keyboard.press('Home');
  await expect(page.getByTestId('tw-chart-readout')).toHaveText(/^pressure: [\d.]+ bar at 2026-01-01T00:00:00Z$/);
  await page.keyboard.press('+');
  await expect(plot).not.toHaveAttribute('data-range', '');
  // The range shows at once; the count, once the rows in it are drawn.
  await expect(status).not.toContainText('20,000 of 20,000');
  const matched = Number((/· ([\d,]+) of/.exec((await status.textContent()) ?? '')?.[1] ?? '').replace(/,/g, ''));
  expect(matched).toBeGreaterThan(9_000);
  expect(matched).toBeLessThan(11_000);
  await page.getByTestId('tw-chart-summary').locator('summary').click();
  await expect(page.getByTestId('tw-chart-summary').locator('tbody tr')).toHaveCount(1);
  await expect(page.getByTestId('tw-chart-summary').locator('tbody th')).toHaveText('pressure');
});
