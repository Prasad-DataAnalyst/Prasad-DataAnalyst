import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

/** Runs a command from its menu, found by what it is rather than by its name in the language in use. */
async function command(page: Page, id: string): Promise<void> {
  await page.locator(`[data-menu="${id.split('.')[0] ?? ''}"]`).click();
  await page.locator(`[data-command="${id}"]`).click();
}

async function chooseLanguage(page: Page, id: string): Promise<void> {
  await command(page, 'view.language');
  const dialog = page.getByTestId('tw-language-dialog');
  await dialog.getByTestId(`tw-language-${id}`).check();
  await dialog.getByTestId('tw-language-apply').click();
  await expect(dialog).toBeHidden();
}

/** The texts among these that the pseudo-locale did not translate: each message shows in brackets. */
async function untranslated(items: Locator): Promise<string[]> {
  const texts = (await items.allInnerTexts()).map((s) => s.trim()).filter((s) => s !== '');
  return texts.filter((s) => !/^\[[^]*\]$/.test(s));
}

async function box(l: Locator): Promise<{ x: number; width: number }> {
  const b = await l.boundingBox();
  if (b === null) throw new Error('not on screen');
  return b;
}

test('every message of the frame and the views goes through the translation, the language is kept, and English returns', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await chooseLanguage(page, 'en-XA');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-XA');
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  await expect(page.locator('[data-menu="file"]')).toHaveText('[Ƒîîļéé]');

  // The menu bar, every menu, the toolbar, the dock headings and the status bar.
  expect(await untranslated(page.locator('[data-menu]'))).toEqual([]);
  for (const menu of ['file', 'edit', 'view', 'data', 'review', 'methane', 'reports', 'help']) {
    await page.locator(`[data-menu="${menu}"]`).click();
    expect(await untranslated(page.locator('[role="menu"] [data-command] > span')), menu).toEqual([]);
    await page.keyboard.press('Escape');
  }
  expect(await untranslated(page.locator('[data-stage]'))).toEqual([]);
  expect(await untranslated(page.locator('.tw-toolbar-note'))).toEqual([]);
  expect(await untranslated(page.locator('.tw-dock-head [role="tab"], .tw-dock-head .tw-pane-title'))).toEqual([]);
  expect(await untranslated(page.locator('.tw-statusbar > span'))).toEqual([]);
  expect(await untranslated(page.locator('.tw-tree-item[aria-level="1"] .tw-tree-label'))).toEqual([]);

  // The views: the grid's stage switch and legend, the Properties panel, and the Issues, Log and
  // Jobs panels' headings.
  expect(await untranslated(page.locator('.tw-grid-view [role="radio"], .tw-grid-view .tw-legend'))).toEqual([]);
  await (await app.cell(0, 'Pressure')).click();
  expect(await untranslated(page.getByTestId('tw-properties').locator('h3, h4, dt'))).toEqual([]);
  expect(await untranslated(page.getByTestId('tw-issues-panel').locator('th, label > span'))).toEqual([]);
  await page.locator('.tw-dock-head [role="tab"]').nth(1).click();
  expect(await untranslated(page.getByTestId('tw-log').locator('th:not(:first-child), [role="status"]'))).toEqual([]);
  await page.locator('.tw-dock-head [role="tab"]').nth(2).click();
  expect(await untranslated(page.getByTestId('tw-jobs').locator('th, .tw-empty'))).toEqual([]);

  // The frame's own dialogs.
  await command(page, 'help.about');
  const about = page.locator('dialog[open]');
  expect(await untranslated(about.locator('h2, h3, p, button'))).toEqual([]);
  await page.keyboard.press('Escape');
  await command(page, 'view.arrange');
  expect(await untranslated(page.locator('dialog[open]').locator('h2, th, option, p, button'))).toEqual([]);
  await page.keyboard.press('Escape');
  await command(page, 'help.shortcuts');
  expect(await untranslated(page.locator('dialog[open]').locator('h2, td:nth-child(2), button'))).toEqual([]);
  await page.keyboard.press('Escape');

  // The palette finds a command by its translated name.
  await page.keyboard.press('Control+Shift+P');
  await page.getByTestId('tw-palette-input').fill('ŕééðöö');
  await expect(page.locator('[role="option"]').first()).toHaveAttribute('data-command', 'edit.redo');
  await expect(page.locator('[role="option"]').first()).toContainText('[ÉÉðîîţ] › [Ŕééðöö');
  await page.keyboard.press('Escape');

  // The language outlasts a reload of the window, and English comes back from the same dialog.
  await page.reload();
  // The recovery screen is in the language chosen too.
  await expect(page.getByTestId('tw-recovery-discard')).toHaveText(/^\[.*\]$/);
  await page.getByTestId('tw-recovery-discard').click();
  await page.waitForFunction(() => window.__tracewellReady === true);
  await expect(page.locator('[data-menu="file"]')).toHaveText('[Ƒîîļéé]');
  await chooseLanguage(page, 'en');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.locator('[data-menu="file"]')).toHaveText('File');
});

test('an engine’s refusal shows in the language chosen, with the values as the engine wrote them', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await chooseLanguage(page, 'en-XA');
  const cell = await app.cell(0, 'Pressure');
  await cell.click();
  await page.keyboard.press('Enter');
  const editor = page.getByTestId('tw-cell-editor');
  await editor.fill('abc');
  await editor.press('Enter');
  await page.getByTestId('tw-reason-input').fill('Typed over the gauge reading');
  await page.locator('dialog[open] button[type="submit"]').click();
  // The engine sent its message and fix as templates with values: the text is translated, the
  // column's type is a part translated on its own, and the value typed and the column's name stay
  // as the engine wrote them.
  const banner = page.locator('.tw-error-banner');
  await expect(banner.locator('strong')).toHaveText('["abc" îîš ñööţ áá ṽááļîîð [ñûûɱƀééŕ] ṽááļûûéé ƒööŕ Pressure.]');
  await expect(banner.locator('strong + div')).toHaveText('[ÉÉñţééŕ áá ñûûɱƀééŕ šûûçĥ ááš 1205.3.]');
  await expect(cell).not.toHaveClass(/tw-cell-edited/);
  // A row's place in the file is the engine's text too: translated, with its line number as written.
  await expect(page.locator('.tw-grid-rowhead').first()).toHaveAttribute('title', '[ļîîñéé 2]');
});

test('an issue’s texts show in the language chosen, with their parts translated and their values as written', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  await chooseLanguage(page, 'en-XA');
  const panel = page.getByTestId('tw-issues-panel');
  await expect(panel.locator('tr[data-rule]')).toHaveCount(4);
  expect(await untranslated(panel.locator('.tw-issue-title, .tw-issue-message'))).toEqual([]);
  // The rule's message is a template: the count and the columns' names are values as the engine
  // wrote them, and "well_id and date" is a part, translated in its turn.
  const duplicates = panel.locator('tr[data-rule="TW-DQ-003"]');
  await expect(duplicates.locator('.tw-issue-title')).toHaveText('[Ðûûþļîîçááţéé ķééý (îîð ááñð ţîîɱéé)]');
  await expect(duplicates.locator('.tw-issue-message')).toHaveText(
    '[2 ŕööŵš šĥááŕéé ţĥéé šááɱéé [well_id ááñð date] ŵîîţĥ ááñööţĥééŕ ŕööŵ.]',
  );
  await expect(panel.locator('tr[data-rule="TW-TIME-001"] .tw-issue-message')).toHaveText(
    '[2 ŕööŵš ŕééþééááţ áá ţîîɱééšţááɱþ [ƒööŕ ţĥéé šááɱéé well_id].]',
  );
  // The rule's explanation and source are translated where the issue's details and properties show.
  await duplicates.click();
  const detail = panel.locator('.tw-issue-detail');
  expect(await untranslated(detail.locator('header strong, .tw-detail-text'))).toEqual([]);
  const properties = page.getByTestId('tw-properties');
  await expect(properties.locator('p > strong')).toHaveText('[Ðûûþļîîçááţéé ķééý (îîð ááñð ţîîɱéé)]');
  await expect(properties.locator('h4 + p')).toHaveCount(2);
  expect(await untranslated(properties.locator('h4 + p'))).toEqual([]);
});

test('a step’s description shows in the language chosen, with its parts translated and its columns as named', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const [oil, pressure] = [await app.columnId('Oil'), await app.columnId('Pressure')];
  await chooseLanguage(page, 'en-XA');
  await command(page, 'data.resample');
  const dialog = page.getByTestId('tw-resample-dialog');
  await dialog.getByTestId('tw-resample-interval').selectOption('month');
  await dialog.getByTestId('tw-resample-0-column').selectOption(oil);
  await dialog.getByTestId('tw-resample-0-method').selectOption('mean');
  await dialog.getByTestId('tw-resample-add').click();
  await dialog.getByTestId('tw-resample-1-column').selectOption(pressure);
  await dialog.getByTestId('tw-resample-1-method').selectOption('max');
  await dialog.getByTestId('tw-resample-gaps-mark').check();
  // The engine's description is a template: the interval, each method and the list of values are
  // parts, translated in their turn; the columns' names are values as the engine wrote them.
  await expect(dialog.getByTestId('tw-resample-preview').locator('strong')).toHaveText(
    '[Ŕééšááɱþļéé ƀý [ɱööñţĥ] þééŕ well_id: [[Oil ([ɱééááñ])], [Pressure ([ɱááẋ])]]; ééɱþţý [ɱööñţĥš] ɱááŕķééð]',
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await page.getByTestId('tw-reason-input').fill('Monthly report');
  await page.locator('form:has([data-testid="tw-reason-input"]) button[type="submit"]').click();
  await expect(dialog).toBeHidden();
  // The project tree names the step with its interval translated, and Properties its kind.
  const step = page.getByRole('treeitem', { name: '[Ŕééšááɱþļéé ƀý [ɱööñţĥ]]' });
  await expect(step).toBeVisible();
  await step.click();
  const properties = page.getByTestId('tw-properties');
  await expect(properties.locator('dt', { hasText: '[Ķîîñð]' }).locator('+ dd')).toHaveText('[ŕééšááɱþļéé]');
});

test('a unit conversion’s refusal shows in the language chosen, whole sentences with the units as written', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  const id = await app.columnId('Pressure');
  await chooseLanguage(page, 'en-XA');
  await page.getByTestId(`tw-header-menu-${id}`).click();
  await page.getByTestId('tw-header-action-convert').click();
  await page.getByTestId('tw-convert-unit').fill('psig');
  // One template for the reason and one for the fix, so a translation orders each sentence; the
  // units, and the list of units to choose from, are values as the engine wrote them.
  const refusal = page.getByTestId('tw-convert-preview').locator('.tw-error-note');
  await expect(refusal.locator('strong')).toHaveText(
    '[psia îîš ááñ ááƀšööļûûţéé þŕééššûûŕéé ááñð psig îîš áá ĝááûûĝéé þŕééššûûŕéé. Çööñṽééŕţîîñĝ ƀééţŵééééñ ţĥééɱ ñééééðš ţĥéé ļööçááļ ááţɱööšþĥééŕîîç þŕééššûûŕéé, ŵĥîîçĥ Ţŕááçééŵééļļ ðööééš ñööţ ááššûûɱéé.]',
  );
  await expect(refusal.locator('strong + div')).toHaveText(
    "[Çĥööööšéé áá ûûñîîţ ţĥááţ îîš ááļšöö ááƀšööļûûţéé: Pa, kPa, MPa, bar, mbar, psi. ÎÎƒ ţĥéé ṽááļûûééš ááŕéé ŕééááļļý ĝááûûĝéé ŕééááðîîñĝš, çĥááñĝéé ţĥéé çööļûûɱñ'š ûûñîîţ ţöö psig îîñšţééááð ööƒ çööñṽééŕţîîñĝ.]",
  );
});

test('a report shows in the language chosen, with the names, the days and the units as the data has them', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText(
    'wells.csv',
    'Well,Day,Gas (MMscf/d),THP (barg)\nW-1,2026-03-01,12.5,45.2\nW-1,2026-03-02,12.4,\nW-2,2026-03-02,8.5,39.8',
  );
  await chooseLanguage(page, 'en-XA');
  await command(page, 'reports.production');
  const view = page.getByTestId('tw-report-view');
  await expect(view.getByTestId('tw-report-notes')).toBeVisible();
  const words = 'legend, .tw-radio, .tw-field > span, .tw-hint, .tw-actions button, .tw-conditions > span, h3, h4';
  expect(await untranslated(view.locator(words))).toEqual([]);
  expect(await untranslated(view.locator('.tw-compare-note, [data-kind] td:last-child'))).toEqual([]);
  expect(await untranslated(view.getByTestId('tw-report-value-0-as').locator('option'))).toEqual([]);
  // What the data names stays: the column that names the series, and each value with its unit.
  expect(await untranslated(view.locator('table th[scope="col"], table th[scope="colgroup"]'))).toEqual([
    ...['Well', 'Gas [MMscf/d]', 'THP [barg]'],
    ...['Gas [MMscf/d]', 'THP [barg]'],
    'Well',
  ]);
  await expect(view.locator('[data-kind="no-row"] td').last()).toHaveText('[Ţĥééŕéé îîš ñöö ŕööŵ.]');
});

test('a right-to-left language mirrors the frame, its keys follow the eye, and numbers stay left to right', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await chooseLanguage(page, 'ar-XB');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'ar-XB');

  // The Project panel's dock is on the right of the views and Properties on the left; the menus
  // start on the right.
  const centre = await box(page.locator('[data-region="centre"]'));
  const project = await box(page.locator('[data-region="left"]'));
  const properties = await box(page.locator('[data-region="right"]'));
  expect(project.x).toBeGreaterThan(centre.x);
  expect(properties.x).toBeLessThan(centre.x);
  expect((await box(page.locator('[data-menu="file"]'))).x).toBeGreaterThan(
    (await box(page.locator('[data-menu="edit"]'))).x,
  );

  // Left goes to the next menu, which is on the left.
  await page.keyboard.press('F10');
  await expect(page.locator('[data-menu="file"]')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('[data-menu="edit"]')).toBeFocused();
  await page.keyboard.press('Escape');

  // The splitter beside the Project dock moves the way the arrow points: left widens the dock.
  const splitters = page.locator('[role="separator"]');
  const near = await splitters.evaluateAll(
    (els, edge) => els.findIndex((el) => Math.abs(el.getBoundingClientRect().right - edge) < 8),
    project.x,
  );
  expect(near).toBeGreaterThanOrEqual(0);
  await splitters.nth(near).focus();
  await page.keyboard.press('ArrowLeft');
  await expect
    .poll(async () => (await box(page.locator('[data-region="left"]'))).width)
    .toBeGreaterThan(project.width + 10);

  // In the grid, Left goes to the next column, which is on the left; a number reads left to right.
  const latitude = await app.cell(0, 'latitude');
  await latitude.click();
  await latitude.press('ArrowLeft');
  await expect(await app.cell(0, 'longitude')).toBeFocused();
  const number = (await app.cell(0, 'longitude')).locator('bdi');
  await expect(number).toHaveAttribute('dir', 'ltr');

  // The map is not mirrored: east stays on the right.
  await command(page, 'view.map');
  await expect(page.getByTestId('tw-map-canvas')).toHaveAttribute('dir', 'ltr');
});
