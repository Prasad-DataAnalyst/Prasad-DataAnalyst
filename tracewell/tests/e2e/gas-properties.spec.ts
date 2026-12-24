/**
 * Data › Gas properties… (SAD decision D-53) in both editions: a chromatograph's hourly analyses
 * give the calorific value its own data system printed, the rows that are no composition of a gas
 * give none and say why, and the reference temperatures are chosen or come from the conventions.
 */
import { readFileSync } from 'node:fs';
import { expectAllChecksPassed, expectOracleAgrees } from './export-shared';
import { fixturePath } from './files';
import { expect, test } from './fixtures';

const CHROMATOGRAPH = 'csv_gas_chromatograph_hours.csv';

/** What each component column of the chromatograph's file is proposed to hold; C6+ is the user's to say. */
const PROPOSED: Readonly<Record<string, string>> = {
  Methane: 'methane',
  Ethane: 'ethane',
  Propane: 'propane',
  'i-Butane': 'isobutane',
  'n-Butane': 'n-butane',
  'i-Pentane': 'isopentane',
  'n-Pentane': 'n-pentane',
  'C6+': '',
  Nitrogen: 'nitrogen',
  CO2: 'carbon-dioxide',
  H2S: 'hydrogen-sulfide',
};

test("a chromatograph's calorific value checked against ISO 6976, the hours without a composition named", async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture(CHROMATOGRAPH);
  await app.menu('Data', 'Gas properties…');
  const dialog = page.getByTestId('tw-gas-dialog');
  const notes = dialog.getByTestId('tw-gas-notes');

  // Every header that names one component has it proposed; the analyser's own result is no share.
  for (const [column, component] of Object.entries(PROPOSED)) {
    await expect(dialog.getByTestId(`tw-gas-component-${await app.columnId(column)}`), column).toHaveValue(component);
  }
  await expect(dialog.getByTestId(`tw-gas-component-${await app.columnId('GCV')}`)).toHaveCount(0);

  // No reference temperature is assumed, and a column's name states those that are chosen.
  await expect(notes).toHaveText('Choose the reference temperatures of combustion and metering.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await expect(dialog.getByTestId('tw-gas-name-gross_volume')).toHaveValue('GCV');
  await dialog.getByTestId('tw-gas-temperature-combustion').selectOption('15');
  await dialog.getByTestId('tw-gas-temperature-metering').selectOption('15');
  await expect(dialog.getByTestId('tw-gas-name-gross_volume')).toHaveValue('GCV 15/15 °C');
  await dialog.getByTestId(`tw-gas-component-${await app.columnId('C6+')}`).selectOption('n-hexane');

  // The calibration, the lost ethane peak, the drifted nitrogen baseline and the low pressure.
  await expect(notes.getByRole('listitem')).toHaveText([
    'Properties for 20 of 24 rows.',
    /^Their totals differ from 100 % by at most 0\.\d+ mol%\.$/,
    /^2 rows do not add up to within 1 mol% of 100 % and so have no properties: the first, row 12, adds up to 95\.\d+ %\.$/,
    '1 row has a negative share and so no properties.',
    '1 row has no share at all and so no properties.',
    '3 empty cells are read as none of the component.',
    'H2S: volume fractions, read as mole fractions. For an ideal gas they are the same, and for a real gas nearly.',
  ]);
  await expect(dialog.getByTestId('tw-gas-preview')).toContainText(
    'with combustion at 15 °C and metering at 15 °C and 101.325 kPa, where they add up to within 1 mol% of 100 %',
  );
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Check the analyser before its values are billed');
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('tree')).toContainText('Calculate GCV 15/15 °C');

  // Each hour's value is the one the analyser printed, to its last decimal; four hours have none.
  const lines = readFileSync(fixturePath(CHROMATOGRAPH), 'utf8').trim().split('\n').slice(4);
  expect(lines).toHaveLength(24);
  const printed = lines.map((l) => l.split(',').at(-1) ?? '');
  const id = (await app.columnId('GCV 15/15 °C')).replace(/"/g, '');
  const without: number[] = [];
  for (const [row, value] of printed.entries()) {
    const title = await page.getByTestId(`tw-cell-${row}-${id}`).getAttribute('title');
    const calculated = title?.startsWith('n:') === true ? Number(title.slice(2)) : null;
    if (calculated === null) without.push(row);
    else expect(calculated.toFixed(3), `row ${row + 1}`).toBe(value);
  }
  expect(without).toEqual([6, 11, 15, 19]);
  // The analyser went on printing values in three of those hours, one of them 1.4 MJ/Sm3 too low.
  expect(without.map((row) => printed[row])).toEqual(['', '38.438', '40.308', '40.131']);
  // The total says why there is none: it is there for every row that has a composition.
  await expect(await app.cell(11, 'Component total')).toHaveAttribute('title', /^n:95\.\d+$/);

  const { path } = await app.exportProfile('csv');
  await expectAllChecksPassed(page, 'csv');
  const exported = expectOracleAgrees(path, 'check_csv.py') as { manifestColumns: { header: string }[] };
  expect(exported.manifestColumns.map((c) => c.header)).toEqual(
    expect.arrayContaining(['GCV 15/15 °C [MJ/Sm3]', 'Density 15 °C [kg/Sm3]', 'Component total [%]']),
  );
});

test('gas properties at the reference temperatures of the conventions, and at no others', async ({ app, page }) => {
  await app.open();
  // Example 3 of ISO 6976:2016, in mole fractions and without a unit in its headers.
  await app.importText(
    'analysis.csv',
    [
      'Sample,C1,C2,C3,n-C4,i-C4,n-C5,i-C5,neo-C5,n-C6,N2,CO2',
      'A,0.922393,0.025358,0.01519,0.000523,0.001512,0.002846,0.002832,0.001015,0.002865,0.01023,0.015236',
      'B,0.922393,0.025358,0.01519,0.000523,0.001512,0.002846,0.002832,0.001015,0.002865,0.01023,0.015236',
    ].join('\n'),
  );
  await app.menu('File', 'Conventions…');
  const conventions = page.getByTestId('tw-conventions-dialog');
  await conventions.getByTestId('tw-conventions-combustion').selectOption('25');
  await conventions.getByTestId('tw-conventions-metering').selectOption('0');
  await conventions.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Per the sales contract');
  await expect(conventions).toBeHidden();

  await app.menu('Data', 'Gas properties…');
  const dialog = page.getByTestId('tw-gas-dialog');
  const notes = dialog.getByTestId('tw-gas-notes');
  const [combustion, metering] = [
    dialog.getByTestId('tw-gas-temperature-combustion'),
    dialog.getByTestId('tw-gas-temperature-metering'),
  ];
  await expect(combustion).toHaveValue('25');
  await expect(metering).toHaveValue('0');
  await expect(dialog.getByText('The conventions the dataset works to set both.')).toBeVisible();

  // The headers do not say what the numbers are, so the user does; as percentages they are no gas.
  await expect(notes).toHaveText('Choose what the columns without a unit hold.');
  await dialog.getByTestId('tw-gas-unit').selectOption('%');
  await expect(notes.getByRole('alert')).toContainText(
    "No row's components add up to within 1 mol% of 100 %: row 1 adds up to 1 %.",
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-gas-unit').selectOption('fraction');
  await expect(notes).toContainText('Properties for 2 of 2 rows.');

  // One calculation does not mix conventions (FR-CNV-03).
  await combustion.selectOption('15');
  await expect(notes.getByRole('alert')).toContainText(
    'The dataset works to a combustion reference temperature of 25 °C, and this step has 15 °C.',
  );
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await combustion.selectOption('25');

  // The properties of the standard's example, one of them under a name of the user's own.
  for (const property of ['gross_mass', 'total']) await dialog.getByTestId(`tw-gas-property-${property}`).uncheck();
  for (const property of ['net_volume', 'relative_density', 'net_wobbe']) {
    await dialog.getByTestId(`tw-gas-property-${property}`).check();
  }
  await dialog.getByTestId('tw-gas-name-net_volume').fill('Lower heating value');
  await expect(dialog.getByTestId('tw-gas-preview')).toContainText('Lower heating value');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('The contract is at 25/0 °C');
  await expect(dialog).toBeHidden();
  const published: [string, string][] = [
    ['GCV 25/0 °C', '41.89360'],
    ['Lower heating value', '37.85228'],
    ['Wobbe index 25/0 °C', '53.02930'],
    ['Net Wobbe index 25/0 °C', '47.91376'],
    ['Density 0 °C', '0.80701'],
    ['Relative density 0 °C', '0.62411'],
  ];
  for (const [name, value] of published) {
    const title = await (await app.cell(1, name)).getAttribute('title');
    expect(Number(title?.replace(/^n:/, '')).toFixed(5), name).toBe(value);
  }

  // The conventions cannot leave the step behind: it was calculated at the temperatures they had.
  await app.menu('File', 'Conventions…');
  await conventions.getByTestId('tw-conventions-combustion').selectOption('15');
  await conventions.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Another contract');
  await expect(conventions.getByRole('alert')).toBeVisible();
});
