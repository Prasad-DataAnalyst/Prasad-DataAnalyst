/**
 * The WCAG 2.2 AA audit (UI-05, NFR-12; docs/tracewell-accessibility.md). Every view, dialog and
 * menu is checked in both themes against every WCAG 2.0, 2.1 and 2.2 A and AA rule axe has, at any
 * impact, and against what axe does not check: pointer targets of 24 CSS pixels (2.5.8), a focus
 * ring of 3:1 that nothing hides (2.4.7, 1.4.11, 2.4.11), the panels, the map and the chart
 * without dragging (2.5.7), reflow at 320 CSS pixels (1.4.10) and text spacing (1.4.12). Both
 * editions run it.
 */
import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { asThePlantStates, EMISSION_REGISTER } from './emission-register';
import { fixturePath } from './files';
import { chooseFile, expect, test } from './fixtures';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/**
 * Pointer targets under 24 by 24 CSS pixels that no exception of WCAG 2.2 2.5.8 covers. A check
 * box or radio button counts with its label, which is the same target; a link in running text is
 * inline; and the splitters are thin by design, since View › Panel sizes… does what dragging them
 * does with controls of full size (the equivalent exception), so they do not take clicks meant for
 * the panes beside them.
 */
async function undersizedTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const selector =
      'button, a[href], input, select, textarea, summary, [role="button"], [role="menuitem"], [role="tab"], ' +
      '[role="option"], [role="checkbox"], [role="radio"], [role="switch"], [role="treeitem"], [tabindex]:not([tabindex="-1"])';
    const big = (r: DOMRect) => r.width >= 24 && r.height >= 24;
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || big(r) || getComputedStyle(el).visibility === 'hidden') continue;
      if (el.getAttribute('role') === 'separator') continue;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        const label = el.closest('label') ?? (el.id === '' ? null : document.querySelector(`label[for="${el.id}"]`));
        if (label !== null && big(label.getBoundingClientRect())) continue;
      }
      if (el.tagName === 'A') {
        const block = el.closest('p, li, td, dd');
        if (block !== null && (block.textContent ?? '').trim().length > (el.textContent ?? '').trim().length) continue;
      }
      const name = (el.getAttribute('aria-label') ?? el.getAttribute('data-testid') ?? el.textContent ?? '').trim();
      out.push(`${el.tagName.toLowerCase()} "${name.slice(0, 40)}" ${Math.round(r.width)}x${Math.round(r.height)}`);
    }
    return out;
  });
}

/** Every WCAG A and AA rule axe checks passes, at any impact, and every target is large enough. */
async function expectConformant(page: Page, where: string): Promise<void> {
  // The axe package is typed against a newer Playwright; the page object is the same at run time.
  const results = await new AxeBuilder({
    page: page as unknown as ConstructorParameters<typeof AxeBuilder>[0]['page'],
  })
    .withTags(WCAG)
    .analyze();
  const violations = results.violations.map(
    (v) =>
      `${v.id} (${v.impact ?? 'unrated'}): ${v.help}; ${v.nodes
        .slice(0, 3)
        .map((n) => n.target.join(' '))
        .join(', ')}`,
  );
  expect(violations, where).toEqual([]);
  expect(await undersizedTargets(page), `${where}: targets under 24 by 24 CSS pixels`).toEqual([]);
}

/**
 * What is wrong with the focus of the element that has it, or null: a ring of at least 2 pixels
 * whose colour has 3:1 against what it is drawn on (2.4.7, 1.4.11), and the element's middle not
 * covered by anything else (2.4.11, Focus Not Obscured).
 */
async function focusProblem(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el === null || el === document.body) return 'nothing has focus';
    const s = getComputedStyle(el);
    const label = `${el.tagName.toLowerCase()} "${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}"`;
    if (s.outlineStyle === 'none' || parseFloat(s.outlineWidth) < 2) return `${label} shows no focus ring`;
    const rgba = (c: string) => {
      const n = (/rgba?\(([^)]+)\)/.exec(c)?.[1] ?? '0, 0, 0')
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map(Number);
      return { r: n[0] ?? 0, g: n[1] ?? 0, b: n[2] ?? 0, a: n[3] ?? 1 };
    };
    const lum = (c: { r: number; g: number; b: number }) => {
      const f = (v: number) => {
        const x = v / 255;
        return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const fill = (node: Element | null) => {
      for (let n = node; n !== null; n = n.parentElement) {
        const c = getComputedStyle(n).backgroundColor;
        if (rgba(c).a > 0) return c;
      }
      return 'rgb(255, 255, 255)';
    };
    // An inset ring is drawn over the element's own fill, any other over what is around it.
    const behind = parseFloat(s.outlineOffset) < 0 ? fill(el) : fill(el.parentElement);
    const [hi, lo] = [lum(rgba(s.outlineColor)), lum(rgba(behind))].sort((x, y) => y - x);
    const ratio = ((hi as number) + 0.05) / ((lo as number) + 0.05);
    if (ratio < 3) return `${label}: focus ring ${s.outlineColor} on ${behind} is ${ratio.toFixed(2)}:1`;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (hit === null || !(el === hit || el.contains(hit))) return `${label} is covered where it has focus`;
    return null;
  });
}

async function expectFocusVisible(page: Page, where: string, stops: number | 'dialog'): Promise<void> {
  // In a modal dialog, Tab past its last control goes to the browser, so only its own stops count; what
  // is in a part that is closed is none of them.
  const count =
    stops === 'dialog'
      ? await page
          .locator('dialog[open]')
          .evaluate(
            (d) =>
              [
                ...d.querySelectorAll(
                  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea, summary, [href], [tabindex="0"]',
                ),
              ].filter((x) => x.checkVisibility()).length - 1,
          )
      : stops;
  for (let k = 0; k < count; k++) {
    await page.keyboard.press('Tab');
    expect(await focusProblem(page), `${where}, tab stop ${k + 1}`).toBeNull();
  }
}

/**
 * No part of a dialog scrolls sideways, so a narrow window hides none of it. A field may, for a long
 * text typed in it, and so may a wide table in a region of its own that takes the focus.
 */
async function expectNothingSideways(dialog: Locator, where = 'the dialog'): Promise<void> {
  const sideways = await dialog.evaluate((el) =>
    [el, ...Array.from(el.querySelectorAll('*'))]
      .filter((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).overflowX !== 'visible')
      .filter((x) => !x.matches('input, .tw-visually-hidden, [role="region"][tabindex="0"]'))
      .map((x) => `${x.tagName.toLowerCase()}.${x.className}`),
  );
  expect.soft(sideways, `parts of ${where} that scroll sideways`).toEqual([]);
}

/** Waits until a dialog that asks the engine for what it shows has it: nothing in it changed for 200 ms. */
async function settled(dialog: Locator): Promise<void> {
  await dialog.evaluate(
    (el) =>
      new Promise<void>((done) => {
        const finish = () => {
          observer.disconnect();
          done();
        };
        let quiet = setTimeout(finish, 200);
        const observer = new MutationObserver(() => {
          clearTimeout(quiet);
          quiet = setTimeout(finish, 200);
        });
        observer.observe(el, { childList: true, subtree: true, characterData: true });
      }),
  );
}

async function menu(page: Page, name: string, item: string): Promise<void> {
  await page.getByRole('menubar').getByRole('menuitem', { name, exact: true }).click();
  await page.getByRole('menu', { name }).getByRole('menuitem', { name: item, exact: true }).click();
}

async function dialogConformant(page: Page, name: string, item: string, where: string): Promise<void> {
  await menu(page, name, item);
  await expect(page.locator('dialog[open]').first()).toBeVisible();
  await expectConformant(page, `${where}: ${name} › ${item}`);
  await page.keyboard.press('Escape');
  await expect(page.locator('dialog[open]')).toHaveCount(0);
}

const DIALOGS: [string, string][] = [
  ['Data', 'Convert units…'],
  ['Data', 'Transform coordinates…'],
  ['Data', 'Local time…'],
  ['Data', 'Calculate column…'],
  ['Data', 'Gas properties…'],
  ['Data', 'LNG energy…'],
  ['Data', 'Boil-off…'],
  ['Data', 'Emissions of LNG cargoes…'],
  ['Data', 'Filter…'],
  ['Data', 'Columns…'],
  ['Data', 'Resample…'],
  ['Data', 'Contract…'],
  ['Data', 'Site and asset…'],
  ['Data', 'Override detection…'],
  ['File', 'Project area…'],
  ['File', 'Conventions…'],
  ['File', 'Switch profile…'],
  ['File', 'New project…'],
  ['Methane', 'Technology library…'],
  ['Methane', 'Dataset role…'],
  ['Methane', 'Reconciliation settings…'],
  ['Methane', 'Attribution settings…'],
  ['View', 'Panels…'],
  ['View', 'Panel sizes…'],
  ['View', 'Layouts…'],
  ['View', 'Language…'],
  ['Help', 'Calculation methods…'],
  ['Help', 'Open-source licences'],
  ['Help', 'About Tracewell'],
  ['Help', 'Keyboard shortcuts'],
];

test('WCAG 2.2 AA: every view, dialog and menu, in the light theme', async ({ app, page }) => {
  test.setTimeout(300_000);
  await page.goto('/');
  await page.getByTestId('tw-profile-name').waitFor();
  await expectConformant(page, 'profile dialog');
  await page.getByTestId('tw-profile-name').fill('Prasad');
  await page.getByRole('button', { name: 'Start' }).click();
  await page.waitForFunction(() => window.__tracewellReady === true);
  await expectConformant(page, 'empty workbench');
  await expect(page).toHaveTitle('Untitled project – Tracewell');
  for (const name of ['File', 'Edit', 'View', 'Data', 'Review', 'Methane', 'Reports', 'Help']) {
    await page.getByRole('menubar').getByRole('menuitem', { name, exact: true }).click();
    await expectConformant(page, `menu ${name}`);
    await page.keyboard.press('Escape');
  }

  await chooseFile(page, 'Control+i', fixturePath('csv_well_daily_golden.csv'));
  await expect(page.getByTestId('tw-import-button')).toBeVisible();
  await expectConformant(page, 'import preview');
  await page.getByTestId('tw-import-button').click();
  await expect(page.getByTestId('tw-grid')).toBeVisible();
  // The window's title names the view in front (2.4.2).
  await expect(page).toHaveTitle(/^csv_well_daily_golden – .+ – Tracewell$/);
  await page.locator('[role="gridcell"]').nth(3).click();
  await expectConformant(page, 'data grid with a cell selected');
  await app.runChecks();
  // A job's end is said in a live region, without moving the focus (4.1.3).
  await expect(page.getByTestId('tw-announcer')).toHaveText(/: finished\.$/);
  await menu(page, 'View', 'Issues register');
  await expect(page.getByTestId('tw-issues-view')).toBeVisible();
  await page.getByTestId('tw-issues-view').locator('tr[data-rule]').first().click();
  await expectConformant(page, 'issues register with an issue open');
  for (const tab of ['Log', 'Jobs', 'Issues']) {
    await page.getByRole('tab', { name: tab, exact: true }).click();
    await expectConformant(page, `${tab} panel`);
  }
  for (const [name, item] of DIALOGS) await dialogConformant(page, name, item, 'light');
  // A method of the register opened, with a case's input: its terms, lists and table of cases.
  await menu(page, 'Help', 'Calculation methods…');
  const method = page.getByTestId('tw-method-unit-conversion');
  await method.locator('summary').first().click();
  await method.getByRole('table', { name: 'Reference cases' }).locator('summary').first().click();
  await expectConformant(page, 'light: Help › Calculation methods…, a method and a case open');
  await page.keyboard.press('Escape');
  // The wells as the sites of a locations dataset, for Methane › Sites and sources below.
  await menu(page, 'Methane', 'Dataset role…');
  const role = page.getByTestId('tw-methane-role-dialog');
  await role.getByTestId('tw-methane-role-kind').selectOption('locations');
  await role.getByTestId('tw-methane-role-site').selectOption({ label: 'well_id' });
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Each well is a site');
  await expect(role).toBeHidden();
  await page.keyboard.press('Control+Shift+P');
  await page.keyboard.type('con');
  await expectConformant(page, 'command palette');
  await page.keyboard.press('Escape');
  await menu(page, 'Data', 'Mapping templates…');
  await expectConformant(page, 'mapping templates');
  await menu(page, 'Data', 'Recipes…');
  await expectConformant(page, 'recipes');
  await app.importFixture('csv_null_markers.csv');
  await dialogConformant(page, 'Data', 'Join columns…', 'light');
  await menu(page, 'Review', 'Compare…');
  await expectConformant(page, 'compare');
  await menu(page, 'Methane', 'Sites and sources');
  await page.getByTestId('tw-hierarchy-tree').locator('summary').first().click();
  await expectConformant(page, 'sites and sources, a site open');
  await app.exportProfile('csv');
  await expectConformant(page, 'export centre after an export');
  await menu(page, 'View', 'Map');
  await expectConformant(page, 'map');
  await menu(page, 'View', 'Chart');
  await expect(page.getByTestId('tw-chart-plot')).toBeVisible();
  await page.getByTestId('tw-chart-summary').locator('summary').click();
  await page.getByTestId('tw-chart-columns').locator('summary').click();
  await expectConformant(page, 'chart, its columns and its table open');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tw-chart-columns')).not.toHaveAttribute('open');
  await page.getByTestId('tw-chart-summary').locator('summary').click();
  // Each panel takes the focus in turn, its cursor moved by the arrow keys (2.1.1), and is
  // scrolled into view (2.4.11).
  await page.locator('.tw-chart-panel').first().focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'chart panel with the cursor on a point').toBeNull();
  await page.keyboard.press('ArrowDown');
  expect(await focusProblem(page), 'the next chart panel').toBeNull();
  await expect(page.getByTestId('tw-chart-readout')).not.toBeEmpty();
  // An inventory and a survey of its sites, reconciled, for Methane › Reconcile with a result.
  await app.importText('inventory.csv', 'Site,Source,Emission rate (kg/h)\nNorth,K-101 seal,3\nSouth,W7 tank,0.5');
  await menu(page, 'Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('inventory');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Operator inventory');
  await expect(role).toBeHidden();
  await app.importText(
    'survey.csv',
    'Site,Rate (kg/h),Detected at\nNorth,4,2026-03-02T10:00:00Z\nSouth,0,2026-03-02T11:00:00Z',
  );
  await menu(page, 'Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial survey');
  await expect(role).toBeHidden();
  // A resample's days on a zone's clocks (SAD decision D-44): the day start, the clocks and the zone;
  // and a time-weighted mean, with how values go between readings (D-45).
  await menu(page, 'Data', 'Resample…');
  const resample = page.getByTestId('tw-resample-dialog');
  await resample.getByTestId('tw-resample-day-start').selectOption({ label: '06:00' });
  await resample.getByTestId('tw-resample-clock-zone').check();
  await resample.getByTestId('tw-resample-zone').selectOption('Europe/London');
  await resample.getByTestId('tw-resample-0-method').selectOption('time_mean');
  await expect(resample.getByTestId('tw-resample-interpolation-step')).toBeChecked();
  await expectConformant(page, "light: Data › Resample…, days on a zone's clocks, values between readings");
  await page.keyboard.press('Escape');
  await expect(resample).toBeHidden();
  // The run statuses of the sites' compressors (SAD decision D-50): what each status means.
  await app.importFixture('csv_run_status_on_change.csv');
  await menu(page, 'Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('operations');
  await expect(role.getByTestId('tw-methane-role-states').locator('tbody tr')).toHaveCount(5);
  await expectConformant(page, 'light: Methane › Dataset role…, the states of a run signal');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Run statuses from the historian');
  await expect(role).toBeHidden();
  await menu(page, 'Methane', 'Reconciliation settings…');
  const settings = page.getByTestId('tw-reconciliation-dialog');
  await settings.getByTestId('tw-reconciliation-from').fill('2026-01-01');
  await settings.getByTestId('tw-reconciliation-to').fill('2026-12-31');
  await settings.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Calendar year 2026');
  await expect(settings).toBeHidden();
  await menu(page, 'Methane', 'Reconcile');
  await expect(page.getByTestId('tw-reconcile-datasets')).toBeVisible();
  await expectConformant(page, 'reconciliation with a result');
  await page.getByTestId('tw-reconcile-chart').getByRole('group').focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('tw-reconcile-readout')).toHaveText(/^North: /);
  await expectConformant(page, 'reconciliation: a site of the gap chart read out');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tw-reconcile-site')).toHaveAttribute('data-site', 'North');
  await expect(page.getByTestId('tw-reconcile-site-signals')).toBeVisible();
  await expectConformant(page, 'reconciliation: the rows of a site, its run signals among them');
  // The investigation of a site, recorded from its rows, then the investigations listed.
  await page
    .getByTestId('tw-reconcile-site-investigation')
    .getByRole('button', { name: 'Record an investigation…' })
    .click();
  const investigation = page.getByTestId('tw-investigation-dialog');
  await expect(investigation).toBeVisible();
  await expectConformant(page, 'reconciliation: the investigation of a site');
  await investigation.getByTestId('tw-investigation-cause').selectOption('measurement');
  await investigation.getByTestId('tw-investigation-explanation').fill('The survey flew in a gust of wind.');
  await investigation.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Survey report reviewed');
  await expect(investigation).toBeHidden();
  await expect(page.getByTestId('tw-reconcile-investigations')).toBeVisible();
  await expectConformant(page, 'reconciliation: the investigations');
  // Plumes that name no site, attributed to the wells, for Methane › Attribute with a result.
  await app.importText(
    'plumes.csv',
    'Rate (kg/h),Detected at,Wind direction,Latitude,Longitude\n4,2026-03-02T10:00:00Z,0,57.4820,1.7354\n2,2026-03-02T10:05:00Z,,57.6,1.9',
  );
  await menu(page, 'Methane', 'Dataset role…');
  await role.getByTestId('tw-methane-role-kind').selectOption('measurements');
  await role.getByTestId('tw-methane-role-technology').selectOption('aerial-lidar');
  await role.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Aerial plumes');
  await expect(role).toBeHidden();
  await menu(page, 'Methane', 'Attribution settings…');
  const attribution = page.getByTestId('tw-attribution-dialog');
  await attribution.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The usual settings');
  await expect(attribution).toBeHidden();
  await menu(page, 'Methane', 'Attribute');
  await expect(page.getByTestId('tw-attribute-map')).toHaveAttribute('data-ready', 'true', { timeout: 30_000 });
  await expectConformant(page, 'attribution with a result');
  await page.getByTestId('tw-attribute-rows').locator('tbody tr').first().getByRole('button').click();
  await expect(page.getByTestId('tw-attribute-candidates')).toBeVisible();
  await expectConformant(page, 'attribution: the candidates of a measurement');
});

test('WCAG 2.2 AA: values compared within a tolerance, in both themes and in a narrow window', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  const file = (volumes: number[]) =>
    ['Meter,Day,Volume (Mscf)', ...volumes.map((v, i) => `FT-${1 + (i % 2)},2026-03-0${1 + (i >> 1)},${v}`)].join('\n');
  await app.importText('metered.csv', file([812, 640, 815, 655, 420]));
  await app.importText('booked.csv', file([810, 640, 851, 650]));
  await menu(page, 'Review', 'Compare…');
  const view = page.getByTestId('tw-compare-view');
  await view.getByTestId('tw-compare-left-dataset').selectOption({ label: 'metered' });
  await view.getByTestId('tw-compare-right-dataset').selectOption({ label: 'booked' });
  await view.getByTestId('tw-compare-what-values').check();
  await expectConformant(page, 'compare: values chosen, with their keys');
  await view.getByTestId('tw-compare-tolerance-0-percent').fill('1');
  await view.getByTestId('tw-compare-run').click();
  await expect(view.getByTestId('tw-compare-values')).toContainText('3 of 4');
  await expectConformant(page, 'compare: values within a tolerance');
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await expectConformant(page, 'dark: values within a tolerance');

  // In a narrow window the tables scroll, which the keyboard does too; the view itself does not.
  await page.setViewportSize({ width: 900, height: 700 });
  await expectConformant(page, 'dark, narrow: values within a tolerance');
  const table = view.getByRole('region', { name: 'Table of the differences' });
  await table.focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'dark: the table of the differences').toBeNull();
  await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth), 'the view scrolls sideways').toBeLessThanOrEqual(
    0,
  );
});

test('WCAG 2.2 AA: where the difference of an energy comes from, in both themes and down to 320 pixels', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  const cargoes = (rows: string[]) =>
    ['Cargo,Ship,Volume (m3),Density (kg/m3),GCV (MJ/kg),Energy (MWh)', ...rows].join('\n');
  await app.importText(
    'ship.csv',
    cargoes([
      'C-01,Tern,170000,450.1,54.60,1160500',
      'C-02,Skua,165200,452.0,54.55,1131480',
      'C-03,Tern,168300,448.9,54.71,1148130',
      'C-04,Skua,171050,,54.62,1168300',
      'C-05,Tern,169400,451.2,54.58,1158800',
    ]),
  );
  await app.importText(
    'shore.csv',
    cargoes([
      'C-01,Tern,170430,450.1,54.60,1163430',
      'C-02,Skua,165180,452.1,54.55,1131590',
      'C-03,Tern,168720,448.9,54.71,1151010',
      'C-04,Skua,171010,450.6,54.62,1168960',
      'C-05,Tern,169830,451.2,54.58,1156700',
    ]),
  );
  await menu(page, 'Review', 'Compare…');
  const view = page.getByTestId('tw-compare-view');
  await view.getByTestId('tw-compare-left-dataset').selectOption({ label: 'ship' });
  await view.getByTestId('tw-compare-right-dataset').selectOption({ label: 'shore' });
  await view.getByTestId('tw-compare-what-values').check();
  await view.getByTestId('tw-compare-add-key').click();
  for (const i of [0, 1, 2, 3]) await view.getByTestId(`tw-compare-tolerance-${i}-percent`).fill('0.1');
  await expectConformant(page, 'compare: the values an energy is made of, with their split');
  await view.getByTestId('tw-compare-run').click();
  await expect(view.getByTestId('tw-compare-split-all')).toContainText('4 rows split');
  await expectConformant(page, 'compare: where the difference comes from');
  await view.getByTestId('tw-compare-totals').check();
  await expect(view.getByTestId('tw-compare-stale')).toBeVisible();
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await expectConformant(page, 'dark: where the difference comes from, made with other settings');

  // In a narrow window the tables scroll, which the keyboard does too; the view itself does not.
  await page.setViewportSize({ width: 900, height: 700 });
  await expectConformant(page, 'dark, narrow: where the difference comes from');
  const table = view.getByRole('region', { name: 'Table of what the difference comes from, by Ship' });
  await table.focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'dark: the table of the parts').toBeNull();
  await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  for (const width of [900, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await expect
      .poll(() => view.evaluate((el) => el.scrollWidth - el.clientWidth), `the view scrolls sideways at ${width}`)
      .toBeLessThanOrEqual(0);
  }
});

test('WCAG 2.2 AA: daily and monthly reports, in both themes and in a narrow window', async ({ app, page }) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importText(
    'wells.csv',
    [
      'Well,Day,Gas (MMscf/d),THP (barg)',
      'W-1,2026-03-01,12.5,45.2',
      'W-2,2026-03-01,8.25,',
      'W-1,2026-03-02,12.4,45.1',
      'W-2,2026-03-02,8.5,39.8',
    ].join('\n'),
  );
  await menu(page, 'Reports', 'Daily or monthly report…');
  const view = page.getByTestId('tw-report-view');
  await expect(view.getByTestId('tw-report-notes')).toBeVisible();
  await expectConformant(page, 'daily report');
  await view.getByTestId('tw-report-export').click();
  await expect(view.getByTestId('tw-export-status')).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  await view.locator('summary').click();
  await expectConformant(page, 'daily report exported, its checks open');
  await view.locator('summary').click();
  await view.getByTestId('tw-report-day').fill('2026-03-09');
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('alert')).toBeVisible();
  await expectConformant(page, 'daily report: a day without a row refused, the last report kept');
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await view.getByTestId('tw-report-period-month').check();
  await view.getByTestId('tw-report-month').fill('');
  await view.getByTestId('tw-report-run').click();
  await expect(view.getByRole('heading', { name: 'wells: monthly report, 2026-03' })).toBeVisible();
  await expectConformant(page, 'dark: monthly report');

  // In a narrow window the tables scroll, which the keyboard does too; the view itself does not.
  await page.setViewportSize({ width: 900, height: 700 });
  await expectConformant(page, 'dark, narrow: monthly report');
  const table = view.getByRole('region', { name: 'Table of the series' });
  await table.focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'dark: the table of the series').toBeNull();
  await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth), 'the view scrolls sideways').toBeLessThanOrEqual(
    0,
  );
});

test('WCAG 2.2 AA: gas properties, with what its rows come to, in both themes and in a narrow window', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_gas_chromatograph_hours.csv');
  await menu(page, 'Data', 'Gas properties…');
  const dialog = page.getByTestId('tw-gas-dialog');
  const notes = dialog.getByTestId('tw-gas-notes');
  await expect(notes).toHaveText('Choose the reference temperatures of combustion and metering.');
  await expectConformant(page, 'gas properties: the temperatures still to choose');
  await dialog.getByTestId('tw-gas-temperature-combustion').selectOption('15');
  await dialog.getByTestId('tw-gas-temperature-metering').selectOption('15');
  await expect(notes).toContainText('Properties for 20 of 24 rows.');
  await dialog.locator('summary').click();
  await expectConformant(page, 'gas properties: the preview, the component data open');
  await dialog.getByTestId('tw-gas-tolerance').fill('9');
  await expect(notes.getByRole('alert')).toBeVisible();
  await expectConformant(page, 'gas properties: a tolerance refused');
  await dialog.getByTestId('tw-gas-tolerance').fill('1');
  await expect(notes).toContainText('Properties for 20 of 24 rows.');
  await dialog.locator('select').first().focus();
  await expectFocusVisible(page, 'gas properties', 'dialog');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // In a narrow window nothing of the dialog is lost to the side.
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await page.setViewportSize({ width: 640, height: 700 });
  await menu(page, 'Data', 'Gas properties…');
  await dialog.getByTestId('tw-gas-temperature-combustion').selectOption('25');
  await dialog.getByTestId('tw-gas-temperature-metering').selectOption('0');
  await expect(notes).toContainText('Properties for 20 of 24 rows.');
  await expectConformant(page, 'dark, narrow: gas properties');
  await expectNothingSideways(dialog);
  await page.setViewportSize({ width: 320, height: 700 });
  await expectNothingSideways(dialog);
});

test('WCAG 2.2 AA: LNG energy, with what its rows come to, in both themes and in a narrow window', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_lng_cargo_register.csv');
  await menu(page, 'Data', 'LNG energy…');
  const dialog = page.getByTestId('tw-lng-dialog');
  const notes = dialog.getByTestId('tw-lng-notes');
  const choose = async (gas: string, reference: string) => {
    await dialog.getByTestId('tw-lng-transfer').selectOption('unloading');
    await dialog.getByTestId('tw-gas-temperature-combustion').selectOption(reference);
    await dialog.getByTestId('tw-lng-gas').selectOption(gas);
    await dialog.getByTestId('tw-gas-temperature-metering').selectOption(reference);
    await dialog.getByTestId('tw-lng-energy-unit').selectOption('MMBtu');
    await expect(notes).toContainText('An energy for 12 of 16 rows');
  };
  await expect(notes).toHaveText('Choose whether the LNG was loaded or unloaded.');
  await expectConformant(page, 'LNG energy: the direction still to choose');
  await choose('methane', '15');
  await dialog.locator('summary').click();
  await expectConformant(page, 'LNG energy: the preview, the data of the method open');
  await dialog.getByTestId('tw-gas-tolerance').fill('9');
  await expect(notes.getByRole('alert')).toBeVisible();
  await expectConformant(page, 'LNG energy: a tolerance refused');
  await dialog.getByTestId('tw-gas-tolerance').fill('1');
  await expect(notes).toContainText('An energy for 12 of 16 rows');
  await dialog.locator('select').first().focus();
  await expectFocusVisible(page, 'LNG energy', 'dialog');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // In a narrow window nothing of the dialog is lost to the side.
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await page.setViewportSize({ width: 640, height: 700 });
  await menu(page, 'Data', 'LNG energy…');
  await choose('equilibrium', '0');
  await expectConformant(page, 'dark, narrow: LNG energy');
  await expectNothingSideways(dialog);
  await page.setViewportSize({ width: 320, height: 700 });
  await expectNothingSideways(dialog);
});

test('WCAG 2.2 AA: boil-off, with what its rows come to, in both themes and in a narrow window', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_lng_noon_reports.csv');
  await menu(page, 'Data', 'Boil-off…');
  const dialog = page.getByTestId('tw-boil-off-dialog');
  const notes = dialog.getByTestId('tw-boil-off-notes');
  const field = (of: string) => dialog.getByTestId(`tw-boil-off-${of}`);
  const shareOfCapacity = async () => {
    await field('base').selectOption('typed');
    await field('typed-base').fill('174000');
    await expect(notes).toContainText('Values for 34 of 39 rows.');
  };
  await expect(notes).toHaveText('Choose what the boil-off rate is a share of, as the contract says.');
  await expectConformant(page, 'boil-off: what the rate is a share of still to choose');
  await shareOfCapacity();
  await expectConformant(page, 'boil-off: the preview, with the slips in the reports');
  await field('typed-base').fill('0');
  await expect(notes.getByRole('alert')).toBeVisible();
  await expectConformant(page, 'boil-off: a share of nothing refused');
  await field('typed-base').fill('174000');
  await expect(notes).toContainText('Values for 34 of 39 rows.');
  await dialog.locator('select').first().focus();
  await expectFocusVisible(page, 'boil-off', 'dialog');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // In a narrow window nothing of the dialog is lost to the side, whichever way the rows are read.
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await page.setViewportSize({ width: 640, height: 700 });
  await menu(page, 'Data', 'Boil-off…');
  await shareOfCapacity();
  await expectConformant(page, 'dark, narrow: boil-off');
  await expectNothingSideways(dialog);
  await field('layout').selectOption('passages');
  await expect(notes).toHaveText('Choose the columns of the quantities before and after the passage.');
  await expectConformant(page, 'dark, narrow: boil-off of passages');
  await page.setViewportSize({ width: 320, height: 700 });
  await expectNothingSideways(dialog);
});

test('WCAG 2.2 AA: emissions of LNG cargoes, with what its rows come to, in both themes and in a narrow window', async ({
  app,
  page,
}) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture(EMISSION_REGISTER);
  await menu(page, 'Data', 'Emissions of LNG cargoes…');
  const dialog = page.getByTestId('tw-emissions-dialog');
  const notes = dialog.getByTestId('tw-emissions-notes');
  const field = (of: string) => dialog.getByTestId(`tw-emissions-${of}`);
  await expect(notes).toHaveText('Choose for which energy source 1 is.');
  await expectConformant(page, 'emissions: what each source is still to choose');
  await asThePlantStates(dialog);
  await expect(notes).toContainText('Values for 12 of 15 cargoes.');
  await field('source-5-more').click();
  await field('data').locator('summary').click();
  await expectConformant(page, 'emissions: the preview, a source and the emission factors open');
  await field('source-5-slip').fill('101');
  await expect(notes.getByRole('alert')).toBeVisible();
  await expectConformant(page, 'emissions: a share of more than all of the gas refused');
  await field('source-5-slip').fill('');
  await expect(notes).toContainText('Values for 12 of 15 cargoes.');
  await dialog.locator('select').first().focus();
  await expectFocusVisible(page, 'emissions', 'dialog');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // In a narrow window nothing of the dialog is lost to the side.
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await page.setViewportSize({ width: 640, height: 700 });
  await menu(page, 'Data', 'Emissions of LNG cargoes…');
  await asThePlantStates(dialog);
  await field('source-5-more').click();
  await expect(notes).toContainText('Values for 12 of 15 cargoes.');
  await expectConformant(page, 'dark, narrow: emissions');
  await expectNothingSideways(dialog);
  await page.setViewportSize({ width: 320, height: 700 });
  await expectNothingSideways(dialog);
});

test('WCAG 2.2 AA: emissions statements, in both themes and in a narrow window', async ({ app, page }) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture(EMISSION_REGISTER);
  await menu(page, 'Reports', 'Emissions statements of LNG cargoes…');
  const view = page.getByTestId('tw-statements-view');
  await expect(view).toContainText('No step adds up what was emitted for each cargo yet.');
  await expectConformant(page, 'emissions statements: no step to make them from');
  await view.getByTestId('tw-statements-add-step').click();
  const dialog = page.getByTestId('tw-emissions-dialog');
  await asThePlantStates(dialog);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('State what each cargo caused');
  await expect(dialog).toBeHidden();
  await expectConformant(page, 'emissions statements: who states them still to type');
  await view.getByTestId('tw-statements-reporter').fill('Curlew LNG');
  await view.getByTestId('tw-statements-run').click();
  await expect(view.getByTestId('tw-statements-cargoes').getByRole('button', { name: 'Show the cell' })).toHaveCount(3);
  // The cargo that delivered more than was loaded, with the note that its statement has of it.
  await view.getByRole('button', { name: 'Show the figures of 26-108' }).click();
  await expect(view.getByTestId('tw-statements-shown').getByRole('note')).toBeVisible();
  await expectConformant(page, 'emissions statements: cargoes with and without one');
  await view.getByTestId('tw-statements-export').click();
  await expect(view.getByTestId('tw-export-status')).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  await view.locator('summary').click();
  await expectConformant(page, 'emissions statements exported, their checks open');
  await view.locator('summary').click();
  await view.getByTestId('tw-statements-reporter').fill('Curlew LNG Ltd');
  await expect(view.getByTestId('tw-statements-stale')).toBeVisible();
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await expectConformant(page, 'dark: emissions statements worked out with other settings');

  // In a narrow window the tables scroll, which the keyboard does too; the view itself does not.
  await page.setViewportSize({ width: 900, height: 700 });
  await expectConformant(page, 'dark, narrow: emissions statements');
  const table = view.getByRole('region', { name: 'Table of the sources' });
  await table.focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'dark: the table of the sources').toBeNull();
  await expect.poll(() => table.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  for (const width of [900, 320]) {
    await page.setViewportSize({ width, height: 700 });
    await expect
      .poll(() => view.evaluate((el) => el.scrollWidth - el.clientWidth), `the view scrolls sideways at ${width}`)
      .toBeLessThanOrEqual(0);
  }
});

test('WCAG 2.2 AA: a right-to-left language, the frame mirrored', async ({ app, page }) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  await menu(page, 'View', 'Language…');
  await page.getByTestId('tw-language-ar-XB').check();
  await page.getByTestId('tw-language-apply').click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.locator('[role="gridcell"]').nth(3).click();
  await expectConformant(page, 'right to left: data grid');
  // The menus' names are now written right to left, so they are found by what they are.
  for (const id of ['file', 'view', 'data', 'help']) {
    await page.locator(`[data-menu="${id}"]`).click();
    await expectConformant(page, `right to left: menu ${id}`);
    await page.keyboard.press('Escape');
  }
  for (const command of ['view.arrange', 'view.panel-sizes', 'view.layouts', 'view.language', 'help.about']) {
    await page.locator(`[data-menu="${command.split('.')[0] ?? ''}"]`).click();
    await page.locator(`[data-command="${command}"]`).click();
    await expect(page.locator('dialog[open]').first()).toBeVisible();
    await expectConformant(page, `right to left: ${command}`);
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  }
  // The walk starts at the menu bar, which is on the right now.
  await page.locator('[data-menu="file"]').focus();
  await expectFocusVisible(page, 'right to left: workbench', 30);
});

test('WCAG 2.2 AA: the dark theme and the comfortable density', async ({ app, page }) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  await menu(page, 'View', 'Light/Dark theme');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-theme', 'dark');
  await page.locator('[role="gridcell"]').nth(3).click();
  await expectConformant(page, 'dark: data grid');
  await menu(page, 'View', 'Issues register');
  await expectConformant(page, 'dark: issues register');
  for (const [name, item] of DIALOGS.slice(0, 4)) await dialogConformant(page, name, item, 'dark');
  await dialogConformant(page, 'File', 'Conventions…', 'dark');
  for (const name of ['File', 'Data']) {
    await page.getByRole('menubar').getByRole('menuitem', { name, exact: true }).click();
    await expectConformant(page, `dark: menu ${name}`);
    await page.keyboard.press('Escape');
  }
  await page.keyboard.press('Control+e');
  await expectConformant(page, 'dark: export centre');
  await menu(page, 'View', 'Map');
  await expectConformant(page, 'dark: map');
  await menu(page, 'View', 'Chart');
  await expect(page.getByTestId('tw-chart-plot')).toBeVisible();
  await expectConformant(page, 'dark: chart');
  await page.locator('.tw-chart-panel').first().focus();
  await page.keyboard.press('ArrowRight');
  expect(await focusProblem(page), 'dark: chart panel').toBeNull();
  await menu(page, 'View', 'Compact/Comfortable density');
  await expect(page.locator('.tw-app')).toHaveAttribute('data-density', 'comfortable');
  await menu(page, 'View', 'Issues register');
  await expectConformant(page, 'dark comfortable: issues register');
});

test('focus is always visible, with a ring of 3:1 that nothing covers, in both themes', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await app.runChecks();
  await page.locator('body').focus();
  await expectFocusVisible(page, 'light workbench', 40);
  await menu(page, 'Data', 'Filter…');
  await expectFocusVisible(page, 'light filter dialog', 'dialog');
  // The primary button, whose fill is the accent colour.
  await page.getByTestId('tw-filter-dialog').getByTestId('tw-dialog-apply').focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  expect(await focusProblem(page), 'apply button').toBeNull();
  await page.keyboard.press('Escape');
  await menu(page, 'View', 'Light/Dark theme');
  await page.locator('body').focus();
  await expectFocusVisible(page, 'dark workbench', 30);

  // A cell moved to with the keyboard is never hidden under the grid's sticky header (2.4.11).
  await page.locator('[role="gridcell"][tabindex="0"]').focus();
  for (let k = 0; k < 40; k++) await page.keyboard.press('ArrowDown');
  expect(await focusProblem(page), 'grid cell after 40 rows down').toBeNull();
});

test('the docks are sized without dragging, by View › Panel sizes… (2.5.7)', async ({ app, page }) => {
  await app.open();
  const width = async (region: string) =>
    page.locator(`[data-region="${region}"]`).evaluate((el) => el.getBoundingClientRect().width / window.innerWidth);
  await expect.poll(() => width('left')).toBeCloseTo(0.18, 1);
  await menu(page, 'View', 'Panel sizes…');
  const dialog = page.getByTestId('tw-panel-sizes-dialog');
  await expect(dialog.getByTestId('tw-panel-size-left')).toHaveValue('18');
  await expect(dialog.getByTestId('tw-panel-size-right')).toHaveValue('22');
  await expect(dialog.getByTestId('tw-panel-size-bottom')).toHaveValue('28');
  await dialog.getByTestId('tw-panel-size-left').fill('40');
  await dialog.getByTestId('tw-panel-size-right').fill('40');
  await expect(dialog.getByRole('alert')).toHaveText(
    'The left and right docks together take at most 70 per cent of the width, so the views keep 30.',
  );
  await expect(dialog.getByTestId('tw-panel-sizes-apply')).toBeDisabled();
  await dialog.getByTestId('tw-panel-size-left').fill('30');
  await dialog.getByTestId('tw-panel-size-right').fill('25');
  await dialog.getByTestId('tw-panel-size-bottom').fill('40');
  await dialog.getByTestId('tw-panel-sizes-apply').click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => width('left')).toBeCloseTo(0.3, 1);
  await expect.poll(() => width('right')).toBeCloseTo(0.25, 1);
  const bottom = () =>
    page
      .locator('[data-region="bottom"]')
      .evaluate((el) => el.getBoundingClientRect().height / (el.parentElement?.getBoundingClientRect().height ?? 1));
  await expect.poll(bottom).toBeCloseTo(0.4, 1);
  // Opened again, it shows the sizes the docks have; Default sizes puts them back.
  await menu(page, 'View', 'Panel sizes…');
  await expect(dialog.getByTestId('tw-panel-size-left')).toHaveValue('30');
  await dialog.getByRole('button', { name: 'Default sizes' }).click();
  await dialog.getByTestId('tw-panel-sizes-apply').click();
  await expect.poll(() => width('left')).toBeCloseTo(0.18, 1);
});

/** Whether the open dialog stands within the width of the window. */
function dialogFits(page: Page): Promise<boolean> {
  return page
    .locator('dialog[open]')
    .evaluate((d) => d.getBoundingClientRect().right <= window.innerWidth && d.getBoundingClientRect().left >= 0);
}

test('every dialog reflows at 320 CSS pixels (1.4.10)', async ({ app, page }) => {
  test.setTimeout(240_000);
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  await page.setViewportSize({ width: 320, height: 256 });
  const dialog = page.locator('dialog[open]');
  for (const [name, item] of DIALOGS) {
    await menu(page, name, item);
    await settled(dialog);
    expect.soft(await dialogFits(page), `${name} › ${item} fits the width of the window`).toBe(true);
    await expectNothingSideways(dialog, `${name} › ${item}`);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
});

test('reflow at 320 CSS pixels and text spacing lose nothing (1.4.10, 1.4.12)', async ({ app, page }) => {
  await app.open();
  await app.importFixture('csv_well_daily_golden.csv');
  // Text spacing: line height 1.5, paragraphs 2 em apart, letters 0.12 em and words 0.16 em.
  const clipped = () =>
    page.evaluate(() =>
      Array.from(
        document.querySelectorAll<HTMLElement>(
          'button, [role="menuitem"], [role="tab"], label, h1, h2, h3, h4, legend, .tw-dialog p, .tw-hint',
        ),
      )
        .filter((el) => {
          const s = getComputedStyle(el);
          const hides = (o: string) => o === 'hidden' || o === 'clip';
          return (
            el.getBoundingClientRect().width > 0 &&
            ((hides(s.overflowX) && el.scrollWidth > el.clientWidth + 1) ||
              (hides(s.overflowY) && el.scrollHeight > el.clientHeight + 1))
          );
        })
        .map((el) => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}"`),
    );
  await menu(page, 'Data', 'Filter…');
  const before = new Set(await clipped());
  // Set through the style objects, since the build's Content Security Policy refuses style sheets
  // a page adds of its own.
  await page.evaluate(() => {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('*'))) {
      el.style.setProperty('line-height', '1.5', 'important');
      el.style.setProperty('letter-spacing', '0.12em', 'important');
      el.style.setProperty('word-spacing', '0.16em', 'important');
      if (el.tagName === 'P') el.style.setProperty('margin-bottom', '2em', 'important');
    }
  });
  expect((await clipped()).filter((c) => !before.has(c))).toEqual([]);
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 320, height: 256 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'the page scrolls sideways at 320 pixels').toBeLessThanOrEqual(0);
  await menu(page, 'Data', 'Filter…');
  expect(await dialogFits(page), 'a dialog fits the width of the window').toBe(true);
});

test('keyboard only: import, check and export', async ({ app, page }) => {
  await app.open();
  await chooseFile(page, 'Control+i', fixturePath('csv_null_markers.csv'));
  await page.getByTestId('tw-import-button').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tw-grid')).toBeVisible();

  await page.keyboard.press('Control+k');
  await expect(page.locator('[data-stage="check"]')).toHaveAttribute('data-state', 'done');

  // Move through the grid and edit with the keyboard.
  await page.locator('[role="gridcell"][tabindex="0"]').focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('F2');
  await expect(page.getByTestId('tw-cell-editor')).toBeFocused();
  await page.keyboard.press('Escape');

  await page.keyboard.press('Control+e');
  await page.getByTestId('tw-export-csv').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('tw-export-card-csv').getByTestId('tw-export-status')).toHaveAttribute(
    'data-state',
    'validated',
    {
      timeout: 60_000,
    },
  );
});
