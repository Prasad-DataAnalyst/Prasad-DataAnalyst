import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';

async function menu(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('menubar').getByRole('menuitem', { name, exact: true }).click();
  await page.getByRole('menu', { name }).getByRole('menuitem', { name: item, exact: true }).click();
}

/** The panels a dock shows: its tabs, or the title of its one panel. */
async function dock(page: Page, side: 'left' | 'right' | 'bottom'): Promise<string[]> {
  const d = page.getByTestId(`tw-dock-${side}`);
  if ((await d.count()) === 0) return [];
  const tabs = await d.getByRole('tab').allTextContents();
  return tabs.length > 0 ? tabs : [await d.locator('.tw-pane-title').innerText()];
}

test('panels docked anywhere or hidden, and layouts saved, applied and kept', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  expect(await dock(page, 'left')).toEqual(['PROJECT']);
  expect(await dock(page, 'right')).toEqual(['PROPERTIES']);
  expect(await dock(page, 'bottom')).toEqual(['Issues', 'Log', 'Jobs']);

  // The button at the end of a dock opens View › Panels…; Properties joins the project tree, Log is hidden.
  await page.getByTestId('tw-dock-arrange-right').click();
  const panels = page.getByTestId('tw-panels-dialog');
  await expect(panels.getByTestId('tw-panel-place-properties')).toHaveValue('right');
  await panels.getByTestId('tw-panel-place-properties').selectOption('left');
  await panels.getByTestId('tw-panel-place-log').selectOption('hidden');
  await panels.getByTestId('tw-panels-apply').click();
  await expect(panels).toBeHidden();
  expect(await dock(page, 'left')).toEqual(['Project', 'Properties']);
  expect(await dock(page, 'right')).toEqual([]);
  expect(await dock(page, 'bottom')).toEqual(['Issues', 'Jobs']);
  // The empty right dock takes no room: the views reach the window's edge.
  const centreRight = await page
    .locator('[data-region="centre"]')
    .evaluate((el) => window.innerWidth - el.getBoundingClientRect().right);
  expect(centreRight).toBeLessThan(2);
  // The tabs of a dock move with the arrow keys, and a cell selected shows in Properties, in front.
  const left = page.getByTestId('tw-dock-left');
  await expect(left.getByRole('tab', { name: 'Properties' })).toHaveAttribute('aria-selected', 'true');
  await left.getByRole('tab', { name: 'Properties' }).press('ArrowLeft');
  await expect(left.getByRole('tab', { name: 'Project' })).toHaveAttribute('aria-selected', 'true');
  await expect(left.getByRole('tab', { name: 'Project' })).toBeFocused();
  // A dialog a command opens does not depend on a panel being in front: Properties is behind Project.
  await menu(page, 'File', 'Project area…');
  await expect(page.getByTestId('tw-area-dialog')).toBeVisible();
  await page.getByTestId('tw-area-dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByTestId('tw-area-dialog')).toBeHidden();
  await left.getByRole('tab', { name: 'Project' }).press('End');
  await expect(left.getByTestId('tw-properties')).toBeVisible();

  // A hidden panel comes back from the View menu, in its own dock.
  await menu(page, 'View', 'Log panel');
  expect(await dock(page, 'bottom')).toEqual(['Issues', 'Jobs', 'Log']);
  await expect(page.getByTestId('tw-dock-bottom').getByRole('tab', { name: 'Log' })).toHaveAttribute(
    'aria-selected',
    'true',
  );

  // Saved under a name, the layout comes back after the default one.
  await menu(page, 'View', 'Layouts…');
  const layouts = page.getByTestId('tw-layouts-dialog');
  await expect(layouts).toContainText('No layout has been saved yet.');
  await layouts.getByTestId('tw-layout-name').fill('Review');
  await layouts.getByTestId('tw-layout-save').click();
  await expect(layouts.getByTestId('tw-layouts-status')).toHaveText('The current layout was saved as Review.');
  await expect(layouts.getByTestId('tw-layout-list')).toContainText('Review');
  await layouts.getByTestId('tw-layout-name').fill('review');
  await expect(layouts).toContainText('Replaces the saved layout Review.');
  await layouts.getByRole('button', { name: 'Default layout' }).click();
  await expect(layouts).toBeHidden();
  expect(await dock(page, 'left')).toEqual(['PROJECT']);
  expect(await dock(page, 'right')).toEqual(['PROPERTIES']);
  await menu(page, 'View', 'Layouts…');
  await layouts.getByRole('button', { name: 'Apply the layout Review' }).click();
  expect(await dock(page, 'left')).toEqual(['Project', 'Properties']);

  // The layout and the saved ones outlast a reload of the window (whose unsaved project is let go).
  await page.reload();
  await page.getByRole('button', { name: 'Discard and start a new project' }).click();
  await page.waitForFunction(() => window.__tracewellReady === true);
  await expect(page.getByTestId('tw-dock-left').getByRole('tab', { name: 'Properties' })).toBeVisible();
  await menu(page, 'View', 'Layouts…');
  await layouts.getByRole('button', { name: 'Delete the layout Review' }).click();
  await expect(layouts).toContainText('No layout has been saved yet.');
});
