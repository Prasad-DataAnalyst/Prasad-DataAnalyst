import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

const REDO = 'Redo last undone change…';

/** Whether the Edit menu offers Redo, read with the menu open; the menu is closed again. */
async function redoOffered(page: Page): Promise<boolean> {
  await page.getByRole('menubar').getByRole('menuitem', { name: 'Edit', exact: true }).click();
  const item = page.getByRole('menu', { name: 'Edit' }).getByRole('menuitem', { name: REDO });
  const disabled = await item.getAttribute('aria-disabled');
  await page.keyboard.press('Escape');
  return disabled !== 'true';
}

test('an undone edit or step made again with Redo, until the project changes another way', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  expect(await redoOffered(page)).toBe(false);

  // Undo an edit; Redo is offered, and still is after the project is saved.
  await app.editCell(0, 'Pressure', '1860.5', 'Gauge re-read');
  await app.menu('Edit', 'Undo last change…');
  await app.giveReason('Wrong row');
  await expect(await app.cell(0, 'Pressure')).not.toHaveClass(/tw-cell-edited/);
  await expect.poll(() => redoOffered(page)).toBe(true);
  await app.saveProject();
  await expect.poll(() => redoOffered(page)).toBe(true);

  // Ctrl+Y makes the edit again, with the reason it had to start from.
  await page.keyboard.press('Control+y');
  await expect(page.getByTestId('tw-reason-input')).toHaveValue('Gauge re-read');
  await page.getByRole('button', { name: 'Record' }).click();
  await expect(await app.cell(0, 'Pressure')).toHaveClass(/tw-cell-edited/);
  await expect(await app.cell(0, 'Pressure')).toContainText('1860.5');
  await expect.poll(() => redoOffered(page)).toBe(false);
  await page.getByRole('tab', { name: 'Log' }).click();
  await expect(page.locator('tr[data-action="cell.edit"]')).toHaveCount(2);
  await expect(page.locator('tr[data-action="entry.revert"]')).toHaveCount(1);

  // A step undone is applied again as a job.
  await app.convertColumn('Pressure', 'kPa', 'Report in kPa');
  await app.menu('Edit', 'Undo last change…');
  await app.giveReason('Not yet');
  await expect(page.locator('tr[data-action="entry.revert"]')).toHaveCount(2);
  await expect.poll(() => redoOffered(page)).toBe(true);
  await app.menu('Edit', REDO);
  await app.giveReason('Report in kPa after all');
  await expect(page.locator('tr[data-action="step.apply"]')).toHaveCount(2);

  // Undo it again, then change the project another way: Redo is no longer offered.
  await app.menu('Edit', 'Undo last change…');
  await app.giveReason('Not yet');
  await expect.poll(() => redoOffered(page)).toBe(true);
  await app.editCell(1, 'Pressure', '1900', 'Gauge re-read');
  await expect.poll(() => redoOffered(page)).toBe(false);

  // In a field that takes typing, Ctrl+Z undoes the typing and leaves the project alone.
  await app.menu('View', 'Layouts…');
  const name = page.getByTestId('tw-layout-name');
  await name.pressSequentially('Review');
  await name.press('Control+z');
  await expect(name).not.toHaveValue('Review');
  await expect(page.getByTestId('tw-reason-input')).toBeHidden();
  await page.getByTestId('tw-layouts-dialog').getByRole('button', { name: 'Close' }).click();
  await expect(page.locator('tr[data-action="entry.revert"]')).toHaveCount(3);
});
