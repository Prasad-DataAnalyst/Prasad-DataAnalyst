import { describe, expect, it } from 'vitest';
import { FIXTURE_NAMES, fixtureBytes, fixtureExpectation } from '@tw/fixtures';
import { detectFormat } from './index';

describe('detectFormat', () => {
  it.each(FIXTURE_NAMES)('%s', (name) => {
    expect(detectFormat(fixtureBytes(name), name).value).toBe(fixtureExpectation(name).format);
  });

  it('reads a .txt CSV as csv with medium confidence', () => {
    const d = detectFormat(new TextEncoder().encode('a,b,c\n1,2,3\n'), 'export.txt');
    expect(d).toMatchObject({ value: 'csv', confidence: 'medium', assumed: true });
  });

  it('reads tab-separated text without an extension as tsv', () => {
    expect(detectFormat(new TextEncoder().encode('a\tb\tc\n1\t2\t3\n'), 'export').value).toBe('tsv');
  });

  it('reads JSON with an unexpected extension as GeoJSON with medium confidence', () => {
    expect(detectFormat(new TextEncoder().encode('  {"type":"FeatureCollection"}'), 'wells.dat')).toMatchObject({
      value: 'geojson',
      confidence: 'medium',
    });
  });

  it('reads a JSON array, JSON Lines and a wrapped API response as JSON records', () => {
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(detectFormat(enc('[{"a":1}]'), 'rows.json')).toMatchObject({ value: 'json', confidence: 'high' });
    expect(detectFormat(enc('{"a":1}\n{"a":2}\n'), 'rows.jsonl')).toMatchObject({ value: 'json', confidence: 'high' });
    expect(detectFormat(enc('{"data":[{"a":1}]}'), 'export.dat')).toMatchObject({
      value: 'json',
      confidence: 'medium',
    });
  });

  it('reads a GeoJSON object by its top-level type, not by a type inside a record', () => {
    const enc = (t: string) => new TextEncoder().encode(t);
    expect(detectFormat(enc('{"type":"Feature","geometry":null,"properties":{}}'), 'one.json').value).toBe('geojson');
    expect(detectFormat(enc('{"items":[{"type":"Point","x":1}]}'), 'shapes.json').value).toBe('json');
    expect(detectFormat(enc('{"note":"\\"type\\": \\"Point\\"","rows":[]}'), 'x.json').value).toBe('json');
  });

  it('reads the PAR1 marker as Parquet whatever the extension', () => {
    expect(detectFormat(new Uint8Array([0x50, 0x41, 0x52, 0x31, 0x15, 0]), 'daily.bin')).toMatchObject({
      value: 'parquet',
      confidence: 'high',
    });
  });

  it('reads an SQLite database as a GeoPackage, by its application ID, else with less confidence', () => {
    const sqlite = (id: number) => {
      const head = new Uint8Array(100);
      head.set(new TextEncoder().encode('SQLite format 3\0'));
      new DataView(head.buffer).setUint32(68, id, false);
      return head;
    };
    for (const id of [0x47504b47, 0x47503130, 0x47503131]) {
      expect(detectFormat(sqlite(id), 'layers.bin')).toMatchObject({ value: 'geopackage', confidence: 'high' });
    }
    expect(detectFormat(sqlite(0), 'layers.gpkg')).toMatchObject({ value: 'geopackage', confidence: 'medium' });
    expect(detectFormat(sqlite(0), 'notes.sqlite')).toMatchObject({ value: 'geopackage', confidence: 'low' });
  });

  it('reads a TIFF or BigTIFF header as a GeoTIFF whatever the extension', () => {
    for (const head of [
      [0x49, 0x49, 0x2a, 0],
      [0x4d, 0x4d, 0, 0x2a],
    ]) {
      expect(detectFormat(new Uint8Array([...head, 8, 0, 0, 0]), 'scene.bin')).toMatchObject({
        value: 'geotiff',
        confidence: 'high',
        evidence: 'The file starts with a TIFF header, so it is read as a GeoTIFF.',
      });
    }
    for (const head of [
      [0x49, 0x49, 0x2b, 0],
      [0x4d, 0x4d, 0, 0x2b],
    ]) {
      expect(detectFormat(new Uint8Array([...head, 8, 0, 0, 0]), 'plume.tif')).toMatchObject({
        value: 'geotiff',
        evidence: 'The file starts with a BigTIFF header, so it is read as a GeoTIFF.',
      });
    }
    expect(detectFormat(new Uint8Array([0x49, 0x49, 0x2c, 0]), 'odd.tif').value).toBe('csv');
  });

  it('does not trust a .csv extension on a ZIP archive', () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
    expect(detectFormat(zip, 'renamed.csv')).toMatchObject({ value: 'xlsx', confidence: 'low' });
  });

  it('handles an empty file', () => {
    expect(detectFormat(new Uint8Array(0), 'empty.csv').value).toBe('csv');
  });
});
