/**
 * The open-source libraries Tracewell is built on, as the About and Open-source licences dialogs
 * name them (NFR-08). Each covers one or more production dependencies in package.json, and
 * tests/architecture/sbom.test.ts holds the list to the lockfile, so it cannot drift from what
 * ships. The packages they bring with them, and the Desktop edition's native engine crates, are
 * in the software bill of materials that ships beside the app.
 */
export interface Library {
  /** As the dialogs name it. */
  name: string;
  /** The production dependencies in package.json it covers. */
  packages: readonly string[];
  /** Its SPDX licence, as the lockfile records it. */
  licence: string;
  /** What Tracewell uses it for. */
  use: string;
}

export const LIBRARIES: readonly Library[] = [
  { name: 'React and React DOM', packages: ['react', 'react-dom'], licence: 'MIT', use: 'user interface' },
  { name: 'zustand', packages: ['zustand'], licence: 'MIT', use: 'window state' },
  { name: 'TanStack Virtual', packages: ['@tanstack/react-virtual'], licence: 'MIT', use: 'virtualised data grid' },
  { name: 'react-resizable-panels', packages: ['react-resizable-panels'], licence: 'MIT', use: 'resizable panes' },
  { name: 'Lucide icons', packages: ['lucide-react'], licence: 'ISC', use: 'icons' },
  { name: 'MapLibre GL JS', packages: ['maplibre-gl'], licence: 'BSD-3-Clause', use: 'map view' },
  { name: 'PMTiles', packages: ['pmtiles'], licence: 'BSD-3-Clause', use: 'offline basemap files' },
  {
    name: 'hyparquet and hyparquet-writer',
    packages: ['hyparquet', 'hyparquet-writer'],
    licence: 'MIT',
    use: 'Parquet reading and writing',
  },
  { name: 'fflate', packages: ['fflate'], licence: 'MIT', use: 'ZIP compression' },
  { name: 'saxes', packages: ['saxes'], licence: 'ISC', use: 'Excel and KML XML reading' },
  { name: '@noble/hashes', packages: ['@noble/hashes'], licence: 'MIT', use: 'SHA-256' },
  { name: '@streamparser/json', packages: ['@streamparser/json'], licence: 'MIT', use: 'streaming JSON and GeoJSON' },
  { name: 'zod', packages: ['zod'], licence: 'MIT', use: 'schema validation' },
];

/**
 * The software bill of materials (CycloneDX) and the third-party licence texts, which every
 * build writes beside index.html (scripts/sbom.mjs).
 */
export const SBOM_FILE = 'sbom.cdx.json';
export const LICENCE_TEXTS_FILE = 'third-party-licences.txt';
