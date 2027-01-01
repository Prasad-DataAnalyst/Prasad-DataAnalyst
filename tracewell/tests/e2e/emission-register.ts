/** The register of an LNG plant's cargoes in Data › Emissions of LNG cargoes…, for the tests that state them (SAD decision D-57). */
import type { Locator } from '@playwright/test';

export const EMISSION_REGISTER = 'csv_lng_emissions_register.csv';

/** What the plant knows and no header says: the engines, what holds what, and where an empty cell means none. */
export async function asThePlantStates(dialog: Locator): Promise<void> {
  const source = (n: number, field: string) => dialog.getByTestId(`tw-emissions-source-${n}-${field}`);
  for (const n of [1, 2]) await source(n, 'per').selectOption('leaving');
  await source(4, 'what').selectOption('ch4_of_co2e');
  for (const n of [5, 8]) await source(n, 'what').selectOption('lng_otto_slow');
  for (const n of [6, 9]) await source(n, 'what').selectOption('lng_otto_medium');
  await source(11, 'what').selectOption('ch4');
  for (const n of [7, 11]) await source(n, 'blank').check();
  await dialog.getByTestId('tw-emissions-all-data').selectOption('primary');
  for (const n of [1, 2]) await source(n, 'data').selectOption('secondary');
  await dialog.getByTestId('tw-emissions-factors').selectOption('eu-mrv-2023');
  await dialog.getByTestId('tw-emissions-potentials').selectOption('ar5-100');
}
