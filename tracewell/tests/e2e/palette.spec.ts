import { expect, test } from './fixtures';

test('the command palette finds a command by a few letters and runs it from the keyboard', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');

  await page.keyboard.press('Control+Shift+P');
  const palette = page.getByTestId('tw-palette');
  const input = palette.getByTestId('tw-palette-input');
  await expect(input).toBeFocused();
  // A join needs a second dataset, so with one open it is listed but cannot run.
  await input.fill('join');
  const join = palette.getByRole('option', { name: /Data › Join columns…/ });
  await expect(join).toHaveAttribute('aria-disabled', 'true');
  await expect(join).toContainText('not available now');
  await page.keyboard.press('Enter');
  await expect(palette).toBeVisible();

  await input.fill('conv');
  const options = palette.getByRole('option');
  await expect(options.first()).toContainText('File › Conventions…');
  await expect(palette.getByRole('option', { name: /Data › Convert units…/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.getByTestId('tw-conventions-dialog')).toBeVisible();
  await page.getByTestId('tw-conventions-dialog').getByTestId('tw-dialog-cancel').click();

  // The command used last comes first next time; a query that finds nothing says so.
  await page.keyboard.press('Control+Shift+P');
  await expect(options.first()).toContainText('File › Conventions…');
  await input.fill('no such thing');
  await expect(palette.getByText('No command matches.')).toBeVisible();
  // Labels that start with the query come first; Down moves through the matches, and Enter runs one.
  await input.fill('panel');
  await expect(options.first()).toHaveText(/View › Panels…|View › Panel sizes…/);
  const texts = await options.allTextContents();
  const log = texts.findIndex((t) => t.startsWith('View › Log panel'));
  expect(log).toBeGreaterThan(1);
  for (let k = 0; k < log; k++) await page.keyboard.press('ArrowDown');
  await expect(options.nth(log)).toHaveAttribute('aria-selected', 'true');
  await expect(input).toHaveAttribute('aria-activedescendant', 'tw-palette-view-log');
  await page.keyboard.press('Enter');
  await expect(palette).toBeHidden();
  await expect(page.getByRole('tab', { name: 'Log' })).toHaveAttribute('aria-selected', 'true');
});
