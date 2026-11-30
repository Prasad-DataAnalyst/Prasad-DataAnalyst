import { readFile } from 'node:fs/promises';
import type { Download, Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';

async function download(page: Page, link: Locator): Promise<{ name: string; text: string }> {
  const [file] = await Promise.all([page.waitForEvent('download'), link.click()]);
  return { name: file.suggestedFilename(), text: await readFile(await pathOf(file), 'utf8') };
}

async function pathOf(file: Download): Promise<string> {
  const path = await file.path();
  if (path === null) throw new Error('The download was not saved.');
  return path;
}

test('About and Open-source licences download the software bill of materials and the licence texts', async ({
  app,
  page,
}) => {
  await app.open();
  await app.menu('Help', 'About Tracewell');
  const about = page.getByRole('dialog', { name: 'About Tracewell' });
  await expect(about.getByText('MapLibre GL JS — BSD-3-Clause')).toBeVisible();

  const bom = await download(page, about.getByTestId('tw-sbom-link'));
  expect(bom.name).toBe('sbom.cdx.json');
  const parsed = JSON.parse(bom.text) as {
    bomFormat: string;
    metadata: { component: { name: string }; properties: { name: string; value: string }[] };
    components: { group?: string; name: string; purl?: string; hashes?: unknown[]; licenses?: unknown[] }[];
  };
  expect(parsed.bomFormat).toBe('CycloneDX');
  expect(parsed.metadata.component.name).toBe('tracewell');
  // Both projects serve the one test build, which carries the Lite edition's files; packaging the
  // Desktop edition replaces them with ones that add the engine's crates (scripts/sbom.mjs).
  expect(parsed.metadata.properties).toContainEqual({ name: 'tracewell:edition', value: 'lite' });
  const react = parsed.components.find((c) => c.group === undefined && c.name === 'react');
  expect(react?.purl).toMatch(/^pkg:npm\/react@\d+\.\d+\.\d+$/);
  expect(parsed.components.every((c) => (c.hashes ?? []).length > 0 && (c.licenses ?? []).length > 0)).toBe(true);

  const texts = await download(page, about.getByTestId('tw-licence-texts-link'));
  expect(texts.name).toBe('third-party-licences.txt');
  expect(texts.text).toMatch(/^Third-party licences: Tracewell Data Workbench /);
  expect(texts.text).toMatch(/^maplibre-gl \S+ \(npm package\)\nLicence: BSD-3-Clause$/m);
  await about.getByRole('button', { name: 'Close' }).click();

  // The Help menu's licences list links to the same files.
  await app.importFixture('csv_well_daily_golden.csv');
  await app.menu('Help', 'Open-source licences');
  const licences = page.getByRole('dialog', { name: 'Open-source licences' });
  await expect(licences.getByRole('row', { name: /PMTiles BSD-3-Clause offline basemap files/ })).toBeVisible();
  expect((await download(page, licences.getByTestId('tw-sbom-link'))).text).toBe(bom.text);
});
