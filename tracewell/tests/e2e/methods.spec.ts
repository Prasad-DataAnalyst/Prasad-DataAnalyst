/**
 * Help › Calculation methods… (FR-PRC-05, SAD decision D-42): the register of calculation methods
 * as the engine gives it, in either edition: its version and the SHA-256 of its file, the methods
 * by category, and a method's formula, sources, uses and reference cases with their inputs.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from './fixtures';

const FILE = readFileSync(new URL('../../src/engine/methods-2026.9.json', import.meta.url));
const SHA256 = createHash('sha256').update(FILE).digest('hex');

test('Help › Calculation methods shows the register by category, each method with its sources and reference cases', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Help', 'Calculation methods…');
  const dialog = page.getByRole('dialog', { name: 'Calculation methods' });
  await expect(dialog.getByTestId('tw-methods-version')).toHaveText(`Register 2026.9, SHA-256 ${SHA256}`);
  await expect(dialog.getByRole('heading', { level: 3 })).toHaveText([
    'Units',
    'Coordinates',
    'Time zones',
    'Calculated columns',
    'Resampling',
    'Checks',
    'Data quality',
    'Comparison',
    'Reports',
    'Methane',
  ]);
  await expect(dialog.locator('details.tw-calc-method')).toHaveCount(27);

  // Closed until asked for; opened, the method states its formula, range, sources and uses.
  const method = dialog.getByTestId('tw-method-unit-conversion');
  const cases = method.getByRole('table', { name: 'Reference cases' });
  await expect(cases).toBeHidden();
  await method.getByText('Unit conversion through SI').click();
  await expect(method.getByText('FR-PRC-01')).toBeVisible();
  await expect(method.locator('dt')).toHaveText(['Formula', 'Range and accuracy', 'Sources', 'Used by']);
  await expect(method.getByText(/^Tracewell unit registry 2026\.1: each unit's factor and offset to SI/)).toBeVisible();
  await expect(method.getByRole('listitem')).toHaveText([
    /^Tracewell unit registry 2026\.1/,
    'Data › Convert units…',
    'Methane › Reconcile, which reads rates in kg/h and amounts in kg',
  ]);

  // Every case, with what it expects in full and how near a result must come.
  await expect(cases.getByRole('row')).toHaveCount(5);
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
