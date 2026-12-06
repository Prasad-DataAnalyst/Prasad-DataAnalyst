import { describe, expect, it } from 'vitest';
import { bytesSource } from '@tw/io';
import { EngineError, type RawRow, type SniffResult } from '@tw/model';
import { lzwDecode, packBitsDecode } from './decode';
import {
  geoKeys,
  lzwEncode,
  packBitsEncode,
  tiePoint,
  writeTiff,
  type TiffFileSpec as FileSpec,
  type TiffImageSpec as ImageSpec,
} from '@tw/fixtures';
import { geotiffImporter, sniffGeoTiff } from './index';

const ctx = () => ({ signal: new AbortController().signal, onBytes: () => undefined, note: () => undefined });

async function readAll(bytes: Uint8Array, image = 0): Promise<RawRow[]> {
  const rows: RawRow[] = [];
  const opts = { format: 'geotiff' as const, geotiff: { image } };
  for await (const batch of geotiffImporter.read(bytesSource(bytes, 'plume.tif'), opts, ctx())) {
    for (const r of batch.rows) rows.push(r);
  }
  return rows;
}

function sniff(bytes: Uint8Array, image?: number): Promise<SniffResult> {
  return sniffGeoTiff(bytesSource(bytes, 'plume.tif'), image);
}

async function refusal(p: Promise<unknown>): Promise<EngineError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof EngineError) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

/** A 5 x 4 float plume over a no-data background, in WGS 84 at 0.001 degree cells. */
const PLUME: ImageSpec = {
  width: 5,
  height: 4,
  kind: 'float',
  bits: 32,
  value: (r, c) => (r === 0 || c === 4 ? -9999 : r * 10 + c + 0.5),
  tags: {
    ...tiePoint(0, 0, 10, 50, 0.001, 0.001),
    ...geoKeys({ model: 2, raster: 1, geographic: 4326, citation: 'WGS 84' }),
    42113: '-9999',
  },
};

describe('GeoTIFF rows', () => {
  it('gives a row per cell with data: row, column, its centre and its bands', async () => {
    const rows = await readAll(writeTiff([PLUME]));
    expect(rows.length).toBe(12);
    expect(rows[0]).toEqual({ srcLoc: 65_536, fields: [1, 0, 10 + 0.5 * 0.001, 50 - 1.5 * 0.001, 10.5] });
    expect(rows.map((r) => r.srcLoc)).toEqual([1, 2, 3].flatMap((r) => [0, 1, 2, 3].map((c) => r * 65_536 + c)));
    expect(rows[11]?.fields).toEqual([3, 3, 10 + 3.5 * 0.001, 50 - 3.5 * 0.001, 33.5]);
  });

  it('describes the file in its sniff', async () => {
    const s = await sniff(writeTiff([PLUME]));
    expect(s.format).toBe('geotiff');
    expect(s.options).toEqual({ format: 'geotiff', geotiff: { image: 0 } });
    expect(s.header).toEqual([['row', 'column', 'longitude', 'latitude', 'band_1']]);
    expect(s.sampleRows.length).toBe(12);
    const d = s.detections;
    expect(Object.keys(d)).toEqual([
      'images',
      'image',
      'bands',
      'nodata',
      'coordinates',
      'crs',
      'columnTypes',
      'columnRoles',
      'rowCount',
    ]);
    expect(d['images']).toMatchObject({ value: ['5 × 4'], evidence: 'The TIFF holds one image of 5 × 4 cells.' });
    expect(d['image']).toMatchObject({ value: 0, confidence: 'high' });
    expect(d['bands']).toMatchObject({
      value: 1,
      evidence:
        'Each cell holds 1 band of 32-bit floating-point numbers, stored in strips of 4 rows, without compression.',
    });
    expect(d['nodata']).toMatchObject({ value: '-9999' });
    expect(d['nodata']?.evidence).toContain('marks -9999 as no data');
    expect(d['coordinates']).toMatchObject({ value: 'longitude, latitude' });
    expect(d['crs']).toMatchObject({
      value: { code: 'EPSG:4326', source: 'geotiff-keys' },
      confidence: 'high',
      evidence: 'The GeoKeys give the geographic coordinate reference system EPSG:4326 (WGS 84).',
    });
    expect(d['columnTypes']?.value).toEqual(['integer', 'integer', 'number', 'number', 'number']);
    expect(d['columnRoles']).toMatchObject({
      value: ['id', 'id', 'longitude', 'latitude', 'measure'],
      evidence:
        'The row and column together identify each cell, the longitude and latitude locate its centre and the bands hold its measurements.',
    });
    expect(d['rowCount']).toMatchObject({
      value: 12,
      evidence: "Of the image's 20 cells, 12 hold data in at least one band.",
    });
  });

  const variants: [string, Partial<ImageSpec>, FileSpec][] = [
    ['big-endian', {}, { le: false }],
    ['BigTIFF', {}, { big: true }],
    ['BigTIFF big-endian', {}, { big: true, le: false }],
    ['strips of one row', { rowsPerStrip: 1 }, {}],
    ['tiles', { tile: [16, 16] }, {}],
    ['LZW', { compression: 5 }, {}],
    ['LZW tiles big-endian', { compression: 5, tile: [16, 16] }, { le: false }],
    ['Deflate', { compression: 8 }, {}],
    ['Adobe Deflate', { compression: 32946, rowsPerStrip: 3 }, {}],
    ['PackBits', { compression: 32773 }, {}],
    ['the floating-point predictor', { compression: 8, predictor: 3 }, {}],
    ['the floating-point predictor, big-endian', { compression: 5, predictor: 3, tile: [16, 16] }, { le: false }],
  ];
  it.each(variants)('reads the same cells from %s', async (_, spec, f) => {
    expect(await readAll(writeTiff([{ ...PLUME, ...spec }], f))).toEqual(await readAll(writeTiff([PLUME])));
  });

  it('reads whole numbers of every size, chunky or planar, with the horizontal predictor', async () => {
    const cases: [NonNullable<ImageSpec['kind']>, number][] = [
      ['uint', 8],
      ['int', 8],
      ['uint', 16],
      ['int', 16],
      ['uint', 32],
      ['int', 32],
    ];
    for (const [kind, bits] of cases) {
      const top = kind === 'int' ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
      const value = (r: number, c: number, b: number) =>
        b === 0 ? top - r * 7 - c : kind === 'int' ? -(r * 3 + c) : r + c;
      const base: ImageSpec = { width: 7, height: 3, bands: 2, kind, bits, value };
      const expected = await readAll(writeTiff([base]));
      expect(expected[0]?.fields).toEqual([0, 0, top, 0]);
      for (const spec of [
        { predictor: 2, compression: 5 },
        { planar: 2 as const, compression: 8, predictor: 2 },
        { planar: 2 as const, tile: [16, 16] as [number, number], compression: 32773 },
      ]) {
        expect(await readAll(writeTiff([{ ...base, ...spec }], { le: false }))).toEqual(expected);
      }
    }
  });

  it('reads 64-bit samples, giving whole numbers past 2^53 as their digits', async () => {
    const big = 2n ** 60n + 1n;
    const rows = await readAll(
      writeTiff([
        {
          width: 2,
          height: 1,
          bands: 2,
          kind: 'int',
          bits: 64,
          value: (_, c, b) => (b === 0 ? (c === 0 ? -big : 5n) : 7n),
        },
      ]),
    );
    expect(rows.map((r) => r.fields)).toEqual([
      [0, 0, '-1152921504606846977', 7],
      [0, 1, 5, 7],
    ]);
    const doubles = await readAll(
      writeTiff([
        { width: 2, height: 1, kind: 'float', bits: 64, compression: 8, predictor: 3, value: (_, c) => c / 3 },
      ]),
    );
    expect(doubles.map((r) => r.fields[2])).toEqual([0, 1 / 3]);
  });

  it('reads samples of 1, 2 and 4 bits', async () => {
    for (const bits of [1, 2, 4]) {
      const value = (r: number, c: number) => (r * 5 + c) % 2 ** bits;
      const rows = await readAll(writeTiff([{ width: 11, height: 2, bits, value, compression: 5 }]));
      expect(rows.map((r) => r.fields[2])).toEqual(
        Array.from({ length: 22 }, (_, k) => value(Math.floor(k / 11), k % 11)),
      );
    }
  });

  it('empties NaN and no-data bands, leaves out cells empty in every band and keeps infinities as text', async () => {
    const rows = await readAll(
      writeTiff([
        {
          width: 3,
          height: 1,
          bands: 2,
          kind: 'float',
          bits: 32,
          value: (_, c, b) =>
            [
              [NaN, -1],
              [Infinity, NaN],
              [-1, 2],
            ][c]?.[b] ?? 0,
          tags: { 42113: ' -1 ' },
        },
      ]),
    );
    expect(rows.map((r) => r.fields)).toEqual([
      [0, 1, 'Infinity', null],
      [0, 2, null, 2],
    ]);
  });

  it('matches no-data the way the samples hold it', async () => {
    const one = (spec: Partial<ImageSpec>, nodata: string) =>
      readAll(writeTiff([{ width: 2, height: 1, value: (_, c) => c, ...spec, tags: { 42113: nodata } }]));
    expect((await one({ kind: 'float', bits: 32, value: (_, c) => (c === 0 ? 0.1 : 1) }, '0.1')).length).toBe(1);
    expect((await one({ kind: 'float', bits: 32, value: (_, c) => (c === 0 ? NaN : 1) }, 'nan')).length).toBe(1);
    expect((await one({}, '0.0')).length).toBe(1);
    expect((await one({}, '1e0')).length).toBe(1);
    // A value the samples cannot hold, or text that is no number, marks nothing.
    const none = await sniff(writeTiff([{ width: 2, height: 1, value: (_, c) => c, tags: { 42113: '-9999' } }]));
    expect(none.detections['nodata']?.evidence).toBe(
      'The GDAL_NODATA tag holds "-9999", which no 8-bit whole number can be, so every cell is imported.',
    );
    expect((await one({}, 'abc')).length).toBe(2);
    expect((await one({}, '0x0')).length).toBe(2);
    const huge = 2n ** 63n - 1n;
    const rows = await readAll(
      writeTiff([
        {
          width: 2,
          height: 1,
          kind: 'int',
          bits: 64,
          value: (_, c) => (c === 0 ? huge : 1n),
          tags: { 42113: String(huge) },
        },
      ]),
    );
    expect(rows.map((r) => r.fields)).toEqual([[0, 1, 1]]);
  });

  it('fills a missing strip or tile with no data, or with zero when the file names none', async () => {
    const tiles: ImageSpec = { ...PLUME, width: 20, height: 20, tile: [16, 16], missing: [1], value: () => 1 };
    const rows = await readAll(writeTiff([tiles]));
    expect(rows.length).toBe(400 - 4 * 16);
    expect(rows.some((r) => r.srcLoc === 16)).toBe(false);
    const zeros = await readAll(writeTiff([withoutNodata(tiles)]));
    expect(zeros.length).toBe(400);
    expect(zeros.find((r) => r.srcLoc === 16)?.fields[4]).toBe(0);
  });
});

function withoutNodata(s: ImageSpec): ImageSpec {
  const tags = { ...s.tags };
  delete tags[42113];
  return { ...s, tags };
}

describe('GeoTIFF placement and CRS', () => {
  it('names projected coordinates easting and northing, and places PixelIsPoint cells at their tie point', async () => {
    const spec: ImageSpec = {
      width: 3,
      height: 2,
      value: () => 1,
      tags: { ...tiePoint(0, 0, 500_000, 6_000_000, 30, 30), ...geoKeys({ model: 1, raster: 2, projected: 32631 }) },
    };
    const s = await sniff(writeTiff([spec]));
    expect(s.header[0]?.slice(0, 4)).toEqual(['row', 'column', 'easting', 'northing']);
    expect(s.detections['columnRoles']?.value).toEqual(['id', 'id', 'easting', 'northing', 'measure']);
    expect(s.detections['crs']?.value).toEqual({ code: 'EPSG:32631', source: 'geotiff-keys' });
    expect(s.detections['coordinates']?.evidence).toContain('its tie point names a cell centre');
    expect(s.sampleRows[0]?.fields.slice(2, 4)).toEqual([500_000, 6_000_000]);
    expect(s.sampleRows[5]?.fields.slice(2, 4)).toEqual([500_060, 5_999_970]);
  });

  it('places cells with a model transformation', async () => {
    const m = [2, 1, 0, 100, -1, -3, 0, 200, 0, 0, 0, 0, 0, 0, 0, 1];
    const rows = await readAll(
      writeTiff([
        {
          width: 2,
          height: 2,
          value: () => 1,
          tags: { 34264: { type: 12, values: m }, ...geoKeys({ model: 1, projected: 27700 }) },
        },
      ]),
    );
    expect(rows.map((r) => r.fields.slice(2, 4))).toEqual([
      [2 * 0.5 + 0.5 + 100, -0.5 - 1.5 + 200],
      [2 * 1.5 + 0.5 + 100, -1.5 - 1.5 + 200],
      [2 * 0.5 + 1.5 + 100, -0.5 - 4.5 + 200],
      [2 * 1.5 + 1.5 + 100, -1.5 - 4.5 + 200],
    ]);
  });

  it('leaves the roles of x and y, and of bands typed from their values, to detection', async () => {
    const s = await sniff(
      writeTiff([{ width: 2, height: 1, kind: 'int', bits: 64, value: () => 1n, tags: tiePoint(0, 0, 0, 0, 1, 1) }]),
    );
    expect(s.header).toEqual([['row', 'column', 'x', 'y', 'band_1']]);
    expect(s.detections['columnRoles']).toMatchObject({
      value: ['id', 'id', null, null, null],
      evidence: 'The row and column together identify each cell.',
    });
  });

  it('says why a CRS is not known', async () => {
    const crs = async (keys: ImageSpec['tags']) =>
      (
        await sniff(
          writeTiff([{ width: 1, height: 1, value: () => 1, tags: { ...tiePoint(0, 0, 0, 0, 1, 1), ...keys } }]),
        )
      ).detections['crs'];
    expect(await crs({})).toMatchObject({ value: { code: 'unknown' }, confidence: 'low' });
    expect((await crs(geoKeys({ model: 1, projected: 32767, citation: 'Local grid' })))?.evidence).toBe(
      'The GeoKeys describe a user-defined projected system (Local grid), which has no EPSG code.',
    );
    expect((await crs(geoKeys({ model: 2 })))?.evidence).toBe(
      'The GeoKeys say the coordinates are geographic but give no EPSG code.',
    );
    expect((await crs({ 34735: { type: 3, values: [2, 1, 0, 0] } }))?.evidence).toContain('does not parse');
  });

  it('gives no coordinates without georeferencing, with control points or with a zero scale', async () => {
    const plain = await sniff(writeTiff([{ width: 2, height: 2, value: () => 1 }]));
    expect(plain.header).toEqual([['row', 'column', 'band_1']]);
    expect(plain.detections['coordinates']).toMatchObject({ value: null });
    expect(plain.detections['crs']).toBeUndefined();
    expect(plain.detections['columnTypes']?.value).toEqual(['integer', 'integer', 'integer']);
    expect(plain.detections['columnRoles']).toMatchObject({
      value: ['id', 'id', 'measure'],
      evidence: 'The row and column together identify each cell and the bands hold its measurements.',
    });
    const gcps = await sniff(
      writeTiff([
        {
          width: 2,
          height: 2,
          value: () => 1,
          tags: { 33922: { type: 12, values: [0, 0, 0, 1, 2, 0, 1, 1, 0, 3, 4, 0] } },
        },
      ]),
    );
    expect(gcps.detections['coordinates']?.evidence).toBe(
      'The GeoTIFF is placed by 2 control points, which are not read, so the cells have no coordinates.',
    );
    const zero = await sniff(writeTiff([{ width: 2, height: 2, value: () => 1, tags: tiePoint(0, 0, 1, 2, 0, 1) }]));
    expect(zero.detections['coordinates']?.evidence).toContain('because its pixel scale is zero');
  });
});

describe('GeoTIFF images and limits', () => {
  const full: ImageSpec = { ...PLUME, width: 8, height: 6, value: (r, c) => r * 8 + c };
  const overview: ImageSpec = { ...full, width: 4, height: 3, subfile: 1, tags: {}, value: (r, c) => 100 + r * 4 + c };
  const mask: ImageSpec = { width: 8, height: 6, value: () => 1, subfile: 4 };

  it('lists the overviews, reads the full resolution by default and an overview when asked', async () => {
    const bytes = writeTiff([full, mask, overview]);
    const s = await sniff(bytes);
    expect(s.detections['images']).toMatchObject({
      value: ['8 × 6', '4 × 3'],
      evidence:
        'The TIFF holds an image of 8 × 6 cells and 1 overview: 4 × 3. It also holds 1 more image (a mask, another page or an overview of other samples), which is not read.',
    });
    const o = await sniff(bytes, 1);
    expect(o.options).toEqual({ format: 'geotiff', geotiff: { image: 1 } });
    expect(o.detections['image']).toMatchObject({ value: 1, source: 'user' });
    const rows = await readAll(bytes, 1);
    expect(rows.length).toBe(12);
    // An overview cell spans two full-resolution cells each way.
    expect(rows[0]?.fields).toEqual([0, 0, 10 + 0.001, 50 - 0.001, 100]);
    await expect(readAll(bytes, 2)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('reads the largest overview within the limits when the full resolution is too large', async () => {
    const wide: ImageSpec = { width: 70_000, height: 1, value: () => 1, compression: 8 };
    const small: ImageSpec = { width: 35_000, height: 1, value: () => 2, compression: 8, subfile: 1 };
    const s = await sniff(writeTiff([wide, small]));
    expect(s.options).toEqual({ format: 'geotiff', geotiff: { image: 1 } });
    expect(s.detections['image']).toMatchObject({ value: 1, confidence: 'medium', assumed: true });
    expect(s.detections['image']?.evidence).toBe(
      'The full-resolution image is not read because it is 70,000 × 1 cells, longer than 65,536 cells on a side; overview 1, of 35,000 × 1 cells (35,000), is the largest image within the limits.',
    );
    const e = await refusal(sniff(writeTiff([wide])));
    expect(e.code).toBe('FORMAT_UNSUPPORTED');
    expect(e.message).toBe(
      'The GeoTIFF is too large to import: it is 70,000 × 1 cells, longer than 65,536 cells on a side, and it has no overview within the limits.',
    );
    expect((await refusal(sniff(writeTiff([wide, small]), 0))).code).toBe('FORMAT_UNSUPPORTED');
  });
});

describe('GeoTIFF refusals', () => {
  it('refuses compression it does not decode, with a fix', async () => {
    const e = await refusal(sniff(writeTiff([{ ...PLUME, compression: 7 }])));
    expect(e.code).toBe('FORMAT_UNSUPPORTED');
    expect(e.message).toBe('The GeoTIFF cannot be read: it is compressed with JPEG.');
    expect(e.fix).toContain('gdal_translate -co COMPRESS=DEFLATE');
    expect((await refusal(sniff(writeTiff([{ ...PLUME, compression: 50000 }])))).message).toContain('Zstandard');
    expect(
      (await refusal(sniff(writeTiff([{ ...PLUME, kind: 'uint', bits: 8, predictor: 3, value: () => 1 }])))).message,
    ).toBe('The GeoTIFF cannot be read: it uses the floating-point predictor on whole numbers.');
  });

  it('refuses samples it does not read', async () => {
    const e = await refusal(
      sniff(
        writeTiff([
          { width: 1, height: 1, kind: 'float', bits: 32, value: () => 1, tags: { 339: { type: 3, values: [6] } } },
        ]),
      ),
    );
    expect(e.code).toBe('PARSE_FAILED');
    expect(e.message).toBe(
      'The GeoTIFF file does not parse: its first image cannot be read: its samples are complex numbers.',
    );
  });

  it('refuses damaged data and structures as parse failures', async () => {
    const damaged = writeTiff([{ ...PLUME, compression: 5, damage: (_, b) => b.subarray(0, 3) }]);
    const e = await refusal(readAll(damaged));
    expect(e.code).toBe('PARSE_FAILED');
    expect(e.message).toBe(
      'The GeoTIFF file does not parse: strip 0 does not decompress: its LZW data is damaged or ends before its cells.',
    );
    const deflate = writeTiff([{ ...PLUME, compression: 8, damage: () => Uint8Array.from([0x78, 0x9c, 0xff, 0xff]) }]);
    expect((await refusal(readAll(deflate))).message).toContain('its Deflate data is damaged');
    const bytes = writeTiff([PLUME]);
    expect((await refusal(sniff(bytes.subarray(0, 12)))).message).toMatch(
      /^The GeoTIFF file does not parse: it ends before byte/,
    );
    const loop = writeTiff([PLUME]);
    const at = new DataView(loop.buffer).getUint32(4, true);
    const n = new DataView(loop.buffer).getUint16(at, true);
    new DataView(loop.buffer).setUint32(at + 2 + n * 12, at, true);
    expect((await refusal(sniff(loop))).message).toBe(
      `The GeoTIFF file does not parse: its directories loop back to byte ${at}.`,
    );
    const fraction = writeTiff([{ ...PLUME, tags: { ...PLUME.tags, 256: { type: 12, values: [5.5] } } }]);
    expect((await refusal(sniff(fraction))).message).toBe(
      'The GeoTIFF file does not parse: tag 256 holds fractions where whole numbers belong.',
    );
  });
});

describe('TIFF decoders', () => {
  it('decodes LZW across width changes, a Clear code and the KwKwK case', () => {
    const data = Uint8Array.from({ length: 70_000 }, (_, i) => (i % 7 === 0 ? (i * 31) & 0xff : (i >> 9) & 0xff));
    const packed = lzwEncode(data);
    expect(lzwDecode(packed, data.length)).toEqual(data);
    expect(lzwDecode(packed, 1000)).toEqual(data.subarray(0, 1000));
    expect(lzwDecode(packed, data.length + 1)).toBeNull();
    const run = new Uint8Array(5000).fill(9);
    expect(lzwDecode(lzwEncode(run), run.length)).toEqual(run);
    expect(lzwDecode(Uint8Array.from([0x80, 0x40, 0x7f]), 2)).toBeNull();
  });

  it('decodes PackBits runs and literals, and refuses data that ends early', () => {
    const data = Uint8Array.from([1, 1, 1, 2, 3, 4, 4, 5, ...new Array<number>(300).fill(6), 7]);
    expect(packBitsDecode(packBitsEncode(data), data.length)).toEqual(data);
    expect(packBitsDecode(Uint8Array.from([0x80, 0xfe, 3, 2, 9]), 3)).toEqual(Uint8Array.from([3, 3, 3]));
    expect(packBitsDecode(Uint8Array.from([4, 1, 2]), 5)).toBeNull();
  });
});
