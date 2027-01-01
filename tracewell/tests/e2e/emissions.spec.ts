/**
 * Data › Emissions of LNG cargoes… and Reports › Emissions statements… (SAD decision D-57) in both
 * editions: a plant's register of cargoes becomes a statement for each cargo of what was emitted
 * until it was delivered. The slips in the register stand out before anything is recorded, and the
 * cargoes they concern get no statement until they are put right. tests/oracle/check_statement.py
 * works every figure out again from the register's own file and reads the documents with two readers.
 */
import { readFileSync } from 'node:fs';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { asThePlantStates, EMISSION_REGISTER as REGISTER } from './emission-register';
import { fixturePath } from './files';
import { expect, test } from './fixtures';
import { extract, runOracle } from './oracle';

const NAME = 'csv_lng_emissions_register';

/**
 * The sources that the register's headers propose: where, what and the column of how much. No header
 * says which engines burned the gas, nor whether the plant's CO₂ equivalent holds its methane.
 */
const PROPOSED = [
  ['production', 'co2e', 'Upstream'],
  ['transmission', 'co2e', 'Pipeline'],
  ['liquefaction', 'co2e', 'Plant emissions'],
  ['liquefaction', '', 'Plant methane'],
  ['ballast', '', 'Main engine gas ballast'],
  ['ballast', '', 'Generator gas ballast'],
  ['ballast', 'mdo', 'MGO ballast'],
  ['laden', '', 'Main engine gas laden'],
  ['laden', '', 'Generator gas laden'],
  ['laden', 'mdo', 'MGO laden'],
  ['laden', '', 'Mast venting laden'],
] as const;

/** The columns that the headers propose for what a statement says of its cargo. */
const DETAILS = [
  ['cargo', 'Cargo'],
  ['vessel', 'Vessel'],
  ['imo_number', 'IMO no.'],
  ['load_port', 'Load port'],
  ['loaded_on', 'Loaded on'],
  ['discharge_port', 'Discharge port'],
  ['delivered_on', 'Delivered on'],
] as const;

/** What the plant's records have in place of the slips, and why, by row and column of the grid. */
const CORRECTIONS = [
  [3, 'Main engine gas laden', '738', 'The engine log of the laden voyage has 738 t'],
  [5, 'Plant shrinkage', '1.0912', 'The plant report has the factor as 1.0912; its inverse was typed'],
  [7, 'Energy loaded', '3783050', 'Loaded and delivered were exchanged; the certificate of quantity has 3,783,050'],
  [7, 'Energy delivered', '3677729', 'Loaded and delivered were exchanged; the discharge report has 3,677,729'],
  [11, 'Generator gas ballast', '91', 'Typed with a minus; the engine log has 91 t'],
] as const;

/** A table's cells as text, row by row, once it is there. */
async function cells(table: Locator): Promise<string[][]> {
  await expect(table).toBeVisible();
  return table
    .locator('tbody tr')
    .evaluateAll((rows) => rows.map((r) => [...r.querySelectorAll('th, td')].map((c) => (c.textContent ?? '').trim())));
}

async function exportStatements(page: Page, testInfo: TestInfo): Promise<{ path: string; fileName: string }> {
  const view = page.getByTestId('tw-statements-view');
  await view.getByTestId('tw-statements-export').click();
  await expect(view.getByTestId('tw-export-status')).toHaveAttribute('data-state', 'validated', { timeout: 60_000 });
  const download = page.waitForEvent('download');
  await view.getByTestId('tw-save-package').click();
  const saved = await download;
  const path = testInfo.outputPath(saved.suggestedFilename());
  await saved.saveAs(path);
  return { path, fileName: saved.suggestedFilename() };
}

/** What the outside check says of the package of a register's statements, which must have no problem. */
function checked(path: string, corrections: Record<string, Record<string, string>>) {
  expect(runOracle('check_package.py', [path])).toMatchObject({
    ok: true,
    problems: [],
    profile: 'emissions-statement',
  });
  const facts = runOracle('check_statement.py', [path, fixturePath(REGISTER), JSON.stringify(corrections)]) as {
    problems: string[];
    figures: number;
    printed: number;
    documents: string[];
    pages: number[];
    intensities: Record<string, string>;
    all: { co2e: string; energy: string; intensity: string };
    differs: Record<string, { stated: string; worked_out: string; added_without_carrying: string }>;
  };
  expect(facts.problems).toEqual([]);
  return facts;
}

test('a statement for each cargo of a plant’s register, once the slips in it are put right', async ({
  app,
  page,
}, testInfo) => {
  await app.open();
  await app.importFixture(REGISTER);
  await app.menu('Data', 'Emissions of LNG cargoes…');
  const dialog = page.getByTestId('tw-emissions-dialog');
  const source = (n: number, field: string) => dialog.getByTestId(`tw-emissions-source-${n}-${field}`);
  for (const [use, column] of [
    ['energy', 'Energy delivered'],
    ['loaded', 'Energy loaded'],
    ['mass', 'LNG delivered'],
  ] as const) {
    await expect(dialog.getByTestId(`tw-emissions-column-${use}`), use).toHaveValue(await app.columnId(column));
  }
  for (const [i, [place, what, column]] of PROPOSED.entries()) {
    await expect(source(i + 1, 'place'), column).toHaveValue(place);
    await expect(source(i + 1, 'what'), column).toHaveValue(what);
    await expect(source(i + 1, 'amount'), column).toHaveValue(await app.columnId(column));
  }
  await expect(source(PROPOSED.length + 1, 'place')).toHaveCount(0);

  // What no header says is asked, one thing at a time, and never assumed.
  const notes = dialog.getByTestId('tw-emissions-notes');
  await expect(notes).toHaveText('Choose for which energy source 1 is.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await asThePlantStates(dialog);

  // The slips in the register stand out before anything is recorded.
  await expect(notes.getByRole('listitem')).toHaveText([
    'Values for 12 of 15 cargoes.',
    '1 cargo lacks a value because a cell is empty or cannot be read: the first is in row 4, Main engine gas laden. If an empty cell there means that there was none, say so at source 8.',
    '2 cargoes lack a value because a cell holds one that cannot be: the first is 0.9164 in row 6, Plant shrinkage.',
    '5 empty cells are read as none.',
    '1 cargo delivered more energy than was loaded, which no voyage does: the first is row 8, with 3,783,050 MMBtu of 3,677,729.',
    'In all, 454,607 t of CO₂ equivalent for 44,231,624 MMBtu delivered: 10.28 kg for each MMBtu.',
    'From 9.886 kg for each MMBtu in row 15 to 10.98 kg in row 3.',
    '32.54 % of it rests on secondary data.',
  ]);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('State what each cargo caused');
  await expect(dialog).toBeHidden();

  await app.menu('Reports', 'Emissions statements of LNG cargoes…');
  const view = page.getByTestId('tw-statements-view');
  const summary = view.getByTestId('tw-statements-summary').getByRole('listitem');
  const [run, exporting] = [view.getByTestId('tw-statements-run'), view.getByTestId('tw-statements-export')];
  for (const [detail, column] of DETAILS) {
    await expect(view.getByTestId(`tw-statements-column-${detail}`).locator('option:checked'), detail).toHaveText(
      column,
    );
  }
  await expect(view).toContainText('Type who states the emissions: the name of a company or a person.');
  await expect(run).toBeDisabled();
  await view.getByTestId('tw-statements-reporter').fill('Curlew LNG');
  await run.click();
  await expect(summary).toHaveText([
    '12 of 15 cargoes have all the values of a statement. The other 3 get none until what is named below is put right.',
    'The 12 statements chosen come to 454,607.0 t of CO₂ equivalent for 44,231,624 MMBtu delivered: 10.278 kg for each MMBtu.',
    '1 cargo is named by several rows, each of which gets a statement: the first is 26-109, in rows 9, 10. Exclude a row that was sent twice, in Data › Exclude rows…',
    '1 cargo delivered more energy than was loaded, which no voyage does: the first is 26-108. Look at both energies before you state it.',
  ]);
  const gaps = view.getByTestId('tw-statements-cargoes').locator('tbody tr').filter({ hasText: 'Show the cell' });
  await expect(gaps).toHaveText([
    /^26-1044No value in Main engine gas laden\./,
    /^26-10660\.9164 in Plant shrinkage cannot be\./,
    /^26-11112-91 in Generator gas ballast cannot be\./,
  ]);

  // Each is put right where it stands, as a decision with its reason.
  await gaps.first().getByRole('button', { name: 'Show the cell' }).click();
  await expect(await app.cell(3, 'Main engine gas laden')).toHaveAttribute('aria-selected', 'true');
  for (const [row, column, value, reason] of CORRECTIONS) await app.editCell(row, column, value, reason);
  await (await app.cell(9, 'Cargo')).click();
  await app.menu('Data', 'Exclude rows…');
  await app.giveReason('The row of 26-109 was sent twice');
  await page.getByRole('tab', { name: `Emissions statements ${NAME}` }).click();
  await expect(view.getByTestId('tw-statements-stale')).toHaveText(
    'The project has changed since these statements were worked out. Work them out again.',
  );
  await expect(exporting).toBeDisabled();
  await run.click();
  await expect(view.getByTestId('tw-statements-stale')).toHaveCount(0);
  await expect(summary).toHaveText([
    '14 of 14 cargoes have all the values of a statement.',
    'The 14 statements chosen come to 533,362.2 t of CO₂ equivalent for 51,498,595 MMBtu delivered: 10.357 kg for each MMBtu.',
  ]);

  // The cargo whose engine log was missing: its stages, its ship's fuel and the cell that was put right.
  await view.getByRole('button', { name: 'Show the figures of 26-104' }).click();
  await expect(view.getByTestId('tw-statements-totals').locator('dd')).toHaveText([
    '38,644.7 t of CO₂ equivalent, 10.499 kg for each of 3,680,846 MMBtu delivered',
    'not given: a source leaves open how much there was',
    '32.9 % of the CO₂ equivalent',
  ]);
  expect(await cells(view.getByTestId('tw-statements-stages'))).toEqual([
    ['Production and gathering', '9,652.1', '2.622', 'not given', '', '100.0 %'],
    ['Transmission', '3,052.3', '0.829', 'not given', '1.0130', '100.0 %'],
    ['Liquefaction, storage and loading', '20,690.7', '5.621', '33.015', '1.0897', '0.0 %'],
    ['Shipping', '5,249.5', '1.426', '30.045', '', '0.0 %'],
    ['Total', '38,644.7', '10.499', 'not given', '', '32.9 %'],
  ]);
  const sources = await cells(view.getByTestId('tw-statements-sources'));
  expect(sources).toHaveLength(11);
  expect(sources[0]?.slice(3)).toEqual([
    '2.3100 kg CO₂e/MMBtu of the 4,178,409 MMBtu that left the stage',
    ...['', '', '', '9,652.1'],
  ]);
  expect(sources[3]?.slice(2)).toEqual([
    'Methane that the CO₂ equivalent holds',
    ...['33.015 t', '', '33.015', '', 'already counted'],
  ]);
  expect(sources[7]).toEqual([
    ...['8', 'Laden voyage', 'LNG in slow-speed Otto engines'],
    ...['738.000 t', '1,995.0', '12.546', '0.080', '2,367.4'],
  ]);
  expect(await cells(view.getByTestId('tw-statements-changes'))).toEqual([
    ['Main engine gas laden', '5', 'The engine log of the laden voyage has 738 t'],
  ]);

  const { path, fileName } = await exportStatements(page, testInfo);
  expect(fileName).toMatch(new RegExp(`^${NAME} emissions statements-e_[0-9a-f]+\\.zip$`));
  await view.getByText('10 read-back checks passed').click();
  await expect(view.getByTestId('tw-check-RB-PDF-CONTENT').first()).toBeVisible();
  const facts = checked(path, {
    '26-104': { 'Main engine gas laden (t)': '738' },
    '26-106': { 'Plant shrinkage': '1.0912' },
    '26-108': { 'Energy loaded (MMBtu)': '3783050', 'Energy delivered (MMBtu)': '3677729' },
    '26-111': { 'Generator gas ballast (t)': '91' },
  });
  expect(facts.documents).toEqual(Object.keys(facts.intensities).map((cargo) => `Emissions statement ${cargo}.pdf`));
  expect(facts.documents).toHaveLength(14);
  expect(facts).toMatchObject({
    figures: 14 * 109,
    printed: 533,
    pages: [3],
    all: { co2e: '533,362.2', energy: '51,498,595', intensity: '10.357' },
  });
  expect(facts.intensities['26-104']).toBe('10.499');
  // The plant's own figures agree with these but for one cargo, whose stages it added as they stand in the register.
  expect(facts.differs).toEqual({
    '26-112': { stated: '9.80', worked_out: '10.37', added_without_carrying: '9.80' },
  });
});

test('a figure typed for every voyage, a slip that the ship measured, and the statement of one of them', async ({
  app,
  page,
}, testInfo) => {
  await app.open();
  await app.importText(
    'voyages.csv',
    [
      'Voyage,Ship,Arrived,Delivered (MMBtu),Main engine gas (t),Pilot oil (t)',
      'S-31,Skua,2026-02-03,3500000,2000,100',
      'S-32,Skua,2026-03-01,3400000,2100,90',
    ].join('\n'),
  );

  // Without a step that adds the emissions up there is nothing to state yet, and the view leads to it.
  await app.menu('Reports', 'Emissions statements of LNG cargoes…');
  const view = page.getByTestId('tw-statements-view');
  await expect(view).toContainText('No step adds up what was emitted for each cargo yet.');
  await view.getByTestId('tw-statements-add-step').click();
  const dialog = page.getByTestId('tw-emissions-dialog');
  const field = (of: string) => dialog.getByTestId(`tw-emissions-${of}`);
  const notes = field('notes');
  await expect(notes).toHaveText('Choose where source 1 was burned or emitted.');
  for (const n of [1, 2]) await field(`source-${n}-place`).selectOption('voyage');
  await field('source-1-what').selectOption('lng_diesel_slow');
  await field('source-1-more').click();
  await field('source-1-slip').fill('0.5');
  await field('source-1-note').fill('Measured on board in 2025');
  await field('source-2-what').selectOption('mdo');
  await field('add').click();
  await field('source-3-place').selectOption('before_loading');
  await field('source-3-what').selectOption('co2e');
  await field('source-3-amount').selectOption('typed');
  await field('source-3-typed').fill('8');
  await field('source-3-unit').selectOption('kgCO2e/MMBtu');
  await field('source-3-per').selectOption('delivered');
  await field('all-data').selectOption('primary');
  await field('source-3-data').selectOption('secondary');
  await field('factors').selectOption('imo-lca-2024');
  await field('potentials').selectOption('typed');
  await field('typed-ch4').fill('30');
  await field('typed-n2o').fill('270');
  await expect(notes.getByRole('listitem')).toHaveText([
    'Values for 2 of 2 cargoes.',
    'In all, 67,773.45 t of CO₂ equivalent for 6,900,000 MMBtu delivered: 9.822 kg for each MMBtu.',
    'From 9.759 kg for each MMBtu in row 1 to 9.887 kg in row 2.',
    '81.45 % of it rests on secondary data.',
  ]);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('State what each voyage caused');
  await expect(dialog).toBeHidden();

  // The voyage names its cargo, as nothing else does.
  await expect(view.getByTestId('tw-statements-column-cargo').locator('option:checked')).toHaveText('Voyage');
  await view.getByTestId('tw-statements-reporter').fill('Skua Shipping');
  await view.getByTestId('tw-statements-run').click();
  expect(await cells(view.getByTestId('tw-statements-cargoes'))).toEqual([
    ['', 'S-31', '1', '3,500,000', '34,157.2', '9.759', 'not given', '82.0 %'],
    ['', 'S-32', '2', '3,400,000', '33,616.2', '9.887', 'not given', '80.9 %'],
  ]);

  // One of the two is stated, in a package with its name.
  const exporting = view.getByTestId('tw-statements-export');
  await expect(exporting).toHaveText('Export 2 statements (PDF)');
  await view.getByTestId('tw-statements-choose-none').click();
  await expect(exporting).toBeDisabled();
  await view.getByRole('checkbox', { name: 'Statement of S-31' }).check();
  await expect(exporting).toHaveText('Export 1 statement (PDF)');
  const { path, fileName } = await exportStatements(page, testInfo);
  expect(fileName).toMatch(/^Emissions statement S-31-e_[0-9a-f]+\.zip$/);
  expect(runOracle('check_package.py', [path])).toMatchObject({
    ok: true,
    problems: [],
    entries: expect.arrayContaining(['Emissions statement S-31.pdf', 'manifest.json']) as unknown,
  });
  const manifest = testInfo.outputPath('manifest.json');
  extract(path, 'manifest.json', manifest);
  const { statement } = JSON.parse(readFileSync(manifest, 'utf8')) as {
    statement: { cargoes: { cargo: string; figures: { co2e: number; intensity: number; stages: unknown[] } }[] };
  };
  expect(statement.cargoes.map((c) => c.cargo)).toEqual(['S-31']);
  // 1,990 of 2,000 t burned and 10 t of methane left the funnel; with the pilot oil and 8 kg for each MMBtu.
  const gas = 1990 * 2.75 + 30 * 10 + 270 * 1990 * 0.000_11;
  const oil = 100 * 3.206 + 30 * 100 * 0.000_05 + 270 * 100 * 0.000_18;
  const figures = statement.cargoes[0]?.figures;
  expect(figures?.co2e).toBeCloseTo(28_000 + gas + oil, 6);
  expect(figures?.intensity).toBeCloseTo((28_000 + gas + oil) / 3500, 9);
  expect(figures?.stages).toMatchObject([{ stage: 'before_loading' }, { stage: 'shipping' }]);

  // A Reviewer may work the statements out, and not export them.
  await app.menu('File', 'Switch profile…');
  const profile = page.getByTestId('tw-profile-dialog');
  await profile.getByRole('radio', { name: 'A new profile' }).check();
  await profile.getByTestId('tw-profile-name').fill('Jane');
  await profile.getByTestId('tw-profile-role').selectOption('Reviewer');
  await profile.getByRole('button', { name: 'Switch' }).click();
  await expect(page.getByTestId('tw-status-user')).toHaveText('Jane · Reviewer');
  await view.getByTestId('tw-statements-choose-all').click();
  await view.getByTestId('tw-statements-reporter').fill('Skua Shipping Ltd');
  await expect(view.getByTestId('tw-statements-stale')).toHaveText(
    'These statements were worked out with other settings. Work them out again to use those above.',
  );
  await view.getByTestId('tw-statements-run').click();
  await expect(view.getByTestId('tw-statements-stale')).toHaveCount(0);
  await expect(exporting).toHaveText('Export 2 statements (PDF)');
  await expect(exporting).toBeDisabled();
});
