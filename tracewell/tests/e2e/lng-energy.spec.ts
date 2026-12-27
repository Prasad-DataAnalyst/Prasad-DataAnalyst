/**
 * Data › LNG energy… (SAD decision D-54) in both editions: a terminal's register of cargoes gives
 * the energy stated for each to its last MMBtu, the cargoes whose stated values are wrong stand out
 * by their deviations, and those that cannot be recalculated have no energy and say why. How the
 * contract works is chosen or comes from the conventions.
 */
import { readFileSync } from 'node:fs';
import { expectAllChecksPassed, expectOracleAgrees } from './export-shared';
import { fixturePath } from './files';
import { expect, test } from './fixtures';

const REGISTER = 'csv_lng_cargo_register.csv';

/** The column of the register proposed for each value the step reads. */
const PROPOSED: Readonly<Record<string, string>> = {
  before: 'Before unloading',
  after: 'After unloading',
  temperature: 'LNG temperature',
  vapourTemperature: 'Vapour temperature',
  vapourPressure: 'Vapour pressure',
  engineRoom: 'Gas to engine room',
  statedEnergy: 'Energy delivered',
  statedDensity: 'Density',
  statedGrossMass: 'GCV',
};

/** The cargoes whose stated energy is wrong, by row, and its deviation from the calculated one in %. */
const WRONG: Readonly<Record<number, number>> = { 3: 0.732107, 6: -0.103978, 10: 0.374645, 15: -70.692906 };

test('the energy of LNG cargoes against the one stated for each, those without an energy named', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importFixture(REGISTER);
  await app.menu('Data', 'LNG energy…');
  const dialog = page.getByTestId('tw-lng-dialog');
  const notes = dialog.getByTestId('tw-lng-notes');
  const choose = (of: string, value: string) => dialog.getByTestId(`tw-lng-${of}`).selectOption(value);

  for (const [use, column] of Object.entries(PROPOSED)) {
    await expect(dialog.getByTestId(`tw-lng-column-${use}`), use).toHaveValue(await app.columnId(column));
  }
  await expect(dialog.getByTestId(`tw-gas-component-${await app.columnId('i-Pentane')}`)).toHaveValue('isopentane');

  // What the contract agrees is asked for, one thing at a time, and never assumed.
  await expect(notes).toHaveText('Choose whether the LNG was loaded or unloaded.');
  await choose('transfer', 'unloading');
  await expect(notes).toHaveText('Choose the reference temperature of combustion.');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await dialog.getByTestId('tw-gas-temperature-combustion').selectOption('15');
  await expect(notes).toHaveText('Choose what the displaced gas is taken as.');
  await choose('gas', 'methane');
  await dialog.getByTestId('tw-gas-temperature-metering').selectOption('15');
  await expect(notes).toHaveText('Choose the unit of the energies.');
  await choose('energy-unit', 'MMBtu');

  // Four cargoes have no energy, each for a reason of its own; one energy is in another unit.
  await expect(notes.getByRole('listitem')).toHaveText([
    'An energy for 12 of 16 rows, 44,510,934.4 MMBtu together.',
    '12 rows state their energy: 41,853,574 MMBtu together, against 44,510,934.4 MMBtu calculated for the same, a deviation of -5.97 %.',
    'The largest deviation is -70.7 %, in row 15.',
    '1 row lacks a value the energy needs: the first, row 5, has none in After unloading.',
    'In 1 row the volume on board does not fall, though the LNG was unloaded: in the first, row 12, it changes by 142,276.3 m³.',
    '1 row does not add up to within 1 mol% of 100 %: the first, row 7, adds up to 103.6 %.',
    '1 row is outside the density method: the first, row 9, is at 115.25 K (-157.9 °C), and the method takes LNG from 90 K to below 115 K (-158.15 °C).',
    '7 empty cells are read as none of the component.',
    '4 rows state no gas to the engine room, which is read as none.',
  ]);
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Check the cargoes before they are paid for');
  await expect(dialog).toBeHidden();

  const lines = readFileSync(fixturePath(REGISTER), 'utf8').trim().split('\n').slice(3);
  expect(lines).toHaveLength(16);
  const ids = new Map<string, string>();
  for (const name of ['Calculated energy', 'Energy deviation', 'Calculated density', 'Calculated GCV by mass 15 °C']) {
    ids.set(name, await app.columnId(name));
  }
  const value = async (row: number, column: string) => {
    const title = await page.getByTestId(`tw-cell-${row}-${ids.get(column) ?? ''}`).getAttribute('title');
    return title?.startsWith('n:') === true ? Number(title.slice(2)) : null;
  };
  const without: number[] = [];
  for (const [i, line] of lines.entries()) {
    const [density = '', gross = '', energy = ''] = line.split(',').slice(-3);
    const calculated = await value(i, 'Calculated energy');
    if (calculated === null) {
      without.push(i + 1);
      continue;
    }
    const deviation = (await value(i, 'Energy deviation')) ?? Number.NaN;
    const wrong = WRONG[i + 1];
    if (wrong !== undefined) {
      expect(deviation, `row ${i + 1}`).toBeCloseTo(wrong, 5);
      continue;
    }
    // A cargo stated rightly: the certificate's energy, density and calorific value to their last digits.
    expect(calculated.toFixed(0), `row ${i + 1}`).toBe(energy);
    expect(Math.abs(deviation)).toBeLessThan(0.0001);
    expect((await value(i, 'Calculated density'))?.toFixed(2)).toBe(density);
    expect((await value(i, 'Calculated GCV by mass 15 °C'))?.toFixed(3)).toBe(gross);
  }
  expect(without).toEqual([5, 7, 9, 12]);

  const { path } = await app.exportProfile('csv');
  await expectAllChecksPassed(page, 'csv');
  const exported = expectOracleAgrees(path, 'check_csv.py') as { manifestColumns: { header: string }[] };
  expect(exported.manifestColumns.map((c) => c.header)).toEqual(
    expect.arrayContaining([
      'Calculated energy [MMBtu]',
      'Energy deviation [%]',
      'Calculated GCV by mass 15 °C [MJ/kg]',
    ]),
  );
});

test('LNG energy from stated values and a gauge pressure, by the conventions of the contract', async ({
  app,
  page,
}) => {
  await app.open();
  await app.importText(
    'certificates.csv',
    [
      'Cargo,Volume loaded (m3),Density (kg/m3),GCV (MJ/kg),Vapour temp (°C),Vapour pressure (mbarg),Atmosphere (mbar),Energy (GJ)',
      'L-1,150000,450.3,54.804,-120,80,1010,3697000',
      'L-2,140000,457.1,54.17,-130,95,1005,3462500',
    ].join('\n'),
  );
  await app.menu('File', 'Conventions…');
  const conventions = page.getByTestId('tw-conventions-dialog');
  await conventions.getByTestId('tw-conventions-combustion').selectOption('15');
  await conventions.getByTestId('tw-conventions-metering').selectOption('15');
  await conventions.getByTestId('tw-conventions-energy').selectOption('GJ');
  await conventions.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Per the sales contract');
  await expect(conventions).toBeHidden();

  await app.menu('Data', 'LNG energy…');
  const dialog = page.getByTestId('tw-lng-dialog');
  const notes = dialog.getByTestId('tw-lng-notes');
  const select = (testId: string) => dialog.getByTestId(testId);
  await expect(select('tw-lng-quality')).toHaveValue('stated');
  await expect(select('tw-gas-temperature-combustion')).toHaveValue('15');
  await expect(select('tw-gas-temperature-metering')).toHaveValue('15');
  await expect(select('tw-lng-energy-unit')).toHaveValue('GJ');
  await expect(select('tw-lng-column-atmosphere')).toHaveValue(await app.columnId('Atmosphere'));

  // Without a composition the displaced gas is methane, and nothing is left to compare but the energy.
  await expect(select('tw-lng-gas').getByRole('option')).toHaveText(['Choose…', 'Pure methane']);
  await select('tw-lng-transfer').selectOption('loading');
  await select('tw-lng-gas').selectOption('methane');
  await expect(notes).toContainText('An energy for 2 of 2 rows');
  await expect(select('tw-lng-output-density')).toHaveCount(0);

  // One calculation does not mix conventions (FR-CNV-03).
  await select('tw-lng-energy-unit').selectOption('MMBtu');
  await expect(notes.getByRole('alert')).toContainText('GJ');
  await expect(dialog.getByTestId('tw-dialog-apply')).toBeDisabled();
  await select('tw-lng-energy-unit').selectOption('GJ');

  await select('tw-lng-output-lng_energy').check();
  await select('tw-lng-name-delivered_energy').fill('Energy by us');
  await expect(dialog.getByTestId('tw-lng-preview')).toContainText('Energy by us [GJ]');
  await dialog.getByTestId('tw-dialog-apply').click();
  await app.giveReason('Check the certificates');
  await expect(dialog).toBeHidden();
  // The LNG alone is the handbook's example, 3 701 736.18 GJ; the gas that made room for it is deducted.
  const energies = await Promise.all(
    ['Calculated LNG energy', 'Calculated gas energy', 'Energy by us'].map(async (name) => {
      const title = await (await app.cell(0, name)).getAttribute('title');
      return Number(title?.replace(/^n:/, ''));
    }),
  );
  expect(energies[0]?.toFixed(2)).toBe('3701736.18');
  expect((energies[0] ?? 0) - (energies[1] ?? 0)).toBeCloseTo(energies[2] ?? 0, 6);
});
