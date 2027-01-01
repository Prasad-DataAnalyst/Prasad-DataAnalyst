/**
 * Help › Calculation methods… (FR-PRC-05, SAD decision D-42): the register of calculation methods
 * as the engine gives it, in either edition: its version and the SHA-256 of its file, the methods
 * by category, and a method's formula, sources, uses and reference cases with their inputs.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from './fixtures';

const FILE = readFileSync(new URL('../../src/engine/methods-2027.1.json', import.meta.url));
const SHA256 = createHash('sha256').update(FILE).digest('hex');

test('Help › Calculation methods shows the register by category, each method with its sources and reference cases', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Help', 'Calculation methods…');
  const dialog = page.getByRole('dialog', { name: 'Calculation methods' });
  await expect(dialog.getByTestId('tw-methods-version')).toHaveText(`Register 2027.1, SHA-256 ${SHA256}`);
  await expect(dialog.getByRole('heading', { level: 3 })).toHaveText([
    'Units',
    'Coordinates',
    'Time zones',
    'Calculated columns',
    'Gas and LNG',
    'Resampling',
    'Checks',
    'Data quality',
    'Comparison',
    'Reports',
    'Methane',
  ]);
  await expect(dialog.locator('details.tw-calc-method')).toHaveCount(33);

  // Closed until asked for; opened, the method states its formula, range, sources and uses.
  const method = dialog.getByTestId('tw-method-unit-conversion');
  const cases = method.getByRole('table', { name: 'Reference cases' });
  await expect(cases).toBeHidden();
  await method.getByText('Unit conversion through SI').click();
  await expect(method.getByText('FR-PRC-01')).toBeVisible();
  await expect(method.locator('dt')).toHaveText(['Formula', 'Range and accuracy', 'Sources', 'Used by']);
  await expect(method.getByText(/^Tracewell unit registry 2027\.1: each unit's factor and offset to SI/)).toBeVisible();
  await expect(method.getByRole('listitem')).toHaveText([
    /^Tracewell unit registry 2027\.1/,
    'Data › Convert units…',
    'Methane › Reconcile, which reads rates in kg/h and amounts in kg',
  ]);

  // Every case, with what it expects in full and how near a result must come.
  await expect(cases.getByRole('row')).toHaveCount(8);
  const pressure = cases.getByRole('row', { name: /Pressure: 1 psia and 14\.696 psia in kPa/ });
  await expect(pressure.getByRole('cell').nth(1)).toHaveText('p in kPa: 6.894757293168361, 101.32535318040223');
  await expect(pressure.getByRole('cell').nth(2)).toHaveText('within ±1e-9');
  const gauge = cases.getByRole('row', { name: /A gauge pressure is not converted to an absolute one/ });
  await expect(gauge.getByRole('cell').nth(1)).toHaveText('Refused with UNIT_GAUGE_ABSOLUTE');
  await expect(gauge.getByRole('cell').nth(2)).toHaveText('—');

  // What a case puts in: the file's lines and the steps, as the register states them.
  await pressure.getByText('File and settings').click();
  await expect(pressure.locator('pre')).toHaveText(
    'p (psia)\n1\n14.696\n\n{"kind":"convert_unit","column":"p","toUnit":"kPa","mode":"replace"}',
  );

  // A gas's properties, each printed to its own number of digits, so each has its own tolerance.
  const gas = dialog.getByTestId('tw-method-iso-6976');
  await gas.getByText('Calorific value, density and Wobbe index of a gas from its composition').click();
  await expect(gas.getByText(/An LNG metering expert has not yet reviewed the method/)).toBeVisible();
  const example = gas.getByRole('row', { name: /example 1: a gas of five components at 15\/15 °C/ });
  await expect(example.getByRole('cell').nth(1).locator('div')).toHaveText([
    'Molar mass in kg/kmol: 17.3884301',
    'Compression factor, with no unit: 0.99776224',
    'GCV by mole in kJ/mol: 906.1799588',
    'GCV by mass in MJ/kg: 52.113961',
    'GCV in MJ/Sm3: 38.410611',
  ]);
  await expect(example.getByRole('cell').nth(2)).toHaveText(
    'Molar mass within ±5e-8; Compression factor within ±5e-9; GCV by mole within ±5e-8; GCV by mass within ±5e-7; GCV within ±5e-7',
  );
  await expect(gas.getByRole('row', { name: /A composition by mass is refused/ })).toContainText(
    'Refused with INVALID_INPUT',
  );

  // A cargo of LNG against the example of the standard, and the density against the laboratory's.
  const energy = dialog.getByTestId('tw-method-lng-energy');
  await energy.getByText('Energy of LNG delivered at custody transfer').click();
  const delivered = energy.getByRole('row', { name: /The example of ISO 6578:1991: 45 550 m³/ });
  await expect(delivered.getByRole('cell').nth(1).locator('div')).toHaveText([
    'Energy delivered in GJ: 1153000',
    'Energy of the gas in GJ: 3460',
  ]);
  await expect(energy.getByRole('row', { name: /^A gauge pressure without the atmospheric pressure/ })).toContainText(
    'Refused with INVALID_INPUT',
  );
  const density = dialog.getByTestId('tw-method-iso-6578-density');
  await density.getByText('Density of LNG from its composition and temperature').click();
  const measured = density.getByRole('row', { name: /Thirteen densities measured in the laboratory/ });
  await expect(measured.getByRole('cell').nth(1)).toHaveText(/^Density deviation in %: 0\.13, 0\.14, 0\.07, /);
  await expect(
    density
      .getByRole('row', { name: /LNG at a limit of the method/ })
      .getByRole('cell')
      .nth(1),
  ).toHaveText(/^Calculated density in kg\/m3: \d+\.\d+(, empty){6}$/);

  // The boil-off of a passage partly off hire, by a charter's own rule.
  const boilOff = dialog.getByTestId('tw-method-boil-off');
  await boilOff.getByText('Boil-off of LNG between two readings of its tanks').click();
  await expect(boilOff.getByText(/^Time charter party of the LNG carrier Golar Winter/).first()).toBeVisible();
  const offHire = boilOff.getByRole('row', {
    name: /A passage of ten days, on hire throughout, off hire for two days/,
  });
  await expect(offHire.getByRole('cell').nth(1).locator('div')).toHaveText([
    'Boil-off in m3: 2500, 2500, 2500, 1800',
    'Boil-off per day in m3/d: 250, 250, 250, 180',
    'Guaranteed boil-off in m3: 2000, 1600, 0, 1600',
    'Excess in m3: 500, 400, 0, -160',
  ]);
  await expect(boilOff.getByRole('row', { name: /A guaranteed share per day is refused/ })).toContainText(
    'Refused with INVALID_INPUT',
  );

  // The emissions of a cargo by the methodology for statements, whose stages do not simply add up.
  const emissions = dialog.getByTestId('tw-method-cargo-emissions');
  await emissions.getByText('Greenhouse gas emissions of an LNG cargo until its delivery').click();
  await expect(emissions.getByText(/an expert in LNG emissions has not yet reviewed the method/)).toBeVisible();
  const chain = emissions.getByRole('row', { name: /A chain of four stages emits 10\.02 kg for each MMBtu/ });
  await expect(chain.getByRole('cell').nth(1).locator('div').first()).toHaveText(
    'Emissions per MMBtu in kgCO2e/MMBtu: 10.02, 8.71428571428571',
  );
  const lacking = emissions.getByRole('row', { name: /^Four cargoes of a plant/ });
  await expect(lacking.getByRole('cell').nth(1).locator('div').first()).toHaveText(
    'Emissions in tCO2e: 38486.5639, 38323.8089, empty, empty',
  );
  await expect(
    emissions.getByRole('row', { name: /^A figure for the energy that left a stage is refused/ }),
  ).toContainText('Refused with INVALID_INPUT');

  // A report's figures, and its settings beside the file it is made of.
  const report = dialog.getByTestId('tw-method-daily-monthly-report');
  await report.getByText('Daily and monthly totals and means').click();
  const tanks = report.getByRole('row', { name: /The first day of a month: tank stocks against the day before/ });
  await expect(tanks.getByRole('cell').nth(1).locator('div')).toHaveText([
    'Closing, all series: day = 1600, before = 2000, change = -400, total = none, mean = none',
    'Closing, T-1: day = 900, before = 1350, change = -450, total = none, mean = none',
    'Sold, all series: day = 500, before = 450, change = 50, total = 500, mean = 500',
  ]);
  await tanks.getByText('File and settings').click();
  await expect(tanks.locator('pre')).toContainText('{"report":{"period":"day","of":"2026-04-01","date":"Day"');

  // A function case gives its input and each output, with a tolerance for each where they differ.
  const plane = dialog.getByTestId('tw-method-tangent-plane');
  await plane.getByText('Distances and bearings on the tangent plane').click();
  const far = plane.getByRole('row', { name: /50 km north-east of a point at 70° N/ });
  await expect(far.getByRole('cell').nth(1).locator('div')).toHaveText(['distance = 50000', 'bearing = 55']);
  await expect(far.getByRole('cell').nth(2)).toHaveText('distance within ±210; bearing within ±0.68');
  await far.getByText('Input', { exact: true }).click();
  expect(JSON.parse((await far.locator('pre').textContent()) ?? '')).toEqual({
    longitude0: 0,
    latitude0: 70,
    longitude: 1.0858346466781403,
    latitude: 70.25379167157178,
  });

  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
});
