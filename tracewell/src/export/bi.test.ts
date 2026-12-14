import { describe, expect, it } from 'vitest';
import { readZip } from '@tw/io';
import type { ValidationCheck } from '@tw/model';
import { CTX, datasetOf, inputOf, viewOf } from './__fixtures__/input';
import { BI_FIELDS_HEADER, biColumns, biDateTime, biDecimal, biHeader, mText, positional, powerQuery } from './bi';
import { retypeBi } from './bi-readback';
import { DEFAULT_WRITERS, buildExport, expectedShape, planExport, readBack, type ExportWriters } from './index';

const view = viewOf(datasetOf());

async function biExport(writers: ExportWriters = DEFAULT_WRITERS) {
  return buildExport(inputOf(view, { profile: 'bi' }), CTX, writers);
}

function failing(checks: ValidationCheck[]): string[] {
  return [...new Set(checks.filter((c) => !c.ok).map((c) => c.id))];
}

/** A seeded stream of doubles of every magnitude, as bits. */
function* doubles(n: number): IterableIterator<number> {
  let s = 0x2545f491;
  const next = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return s >>> 0;
  };
  const view = new DataView(new ArrayBuffer(8));
  for (let i = 0; i < n; i++) {
    view.setUint32(0, next());
    view.setUint32(4, next());
    const x = view.getFloat64(0);
    if (Number.isFinite(x)) yield x;
  }
}

describe('the forms of the Power BI and Tableau profile', () => {
  it('writes every decimal number with a decimal point and never an exponent', () => {
    expect(biDecimal(12)).toBe('12.0');
    expect(biDecimal(-3)).toBe('-3.0');
    expect(biDecimal(-0)).toBe('0.0');
    expect(biDecimal(0.1 + 0.2)).toBe('0.30000000000000004');
    expect(biDecimal(1e-7)).toBe('0.0000001');
    expect(biDecimal(-1.5e-7)).toBe('-0.00000015');
    expect(biDecimal(1e21)).toBe('1000000000000000000000.0');
    expect(biDecimal(1.2345e25)).toBe('12345000000000000000000000.0');
    expect(biDecimal(123456789012345680000)).toBe('123456789012345680000.0');
    expect(biDecimal(5e-324)).toBe(`0.${'0'.repeat(323)}5`);
    expect(biDecimal(Number.MAX_VALUE)).toMatch(/^17976931348623157\d{292}\.0$/);
    expect(positional(42)).toBe('42');
    expect(positional(-1e21)).toBe('-1000000000000000000000');
  });

  it('reads every double back exactly from its decimal form', () => {
    let count = 0;
    for (const x of doubles(20_000)) {
      const back = retypeBi(biDecimal(x), 'number');
      if (!Object.is(back, x === 0 ? 0 : x)) throw new Error(`${x} came back as ${String(back)}`);
      count++;
    }
    expect(count).toBeGreaterThan(19_000);
  });

  it('writes date-times in UTC without an offset, with milliseconds only when there are any', () => {
    expect(biDateTime('2026-03-02T14:00:00.000Z')).toBe('2026-03-02 14:00:00');
    expect(biDateTime('2026-03-02T14:00:00.120Z')).toBe('2026-03-02 14:00:00.120');
    expect(retypeBi('2026-03-02 14:00:00', 'datetime')).toEqual({ datetime: '2026-03-02T14:00:00.000Z' });
    expect(retypeBi('2026-03-02 14:00:00.120', 'datetime')).toEqual({ datetime: '2026-03-02T14:00:00.120Z' });
    expect(retypeBi('2026-03-02T14:00:00.000Z', 'datetime')).toBeUndefined();
    expect(retypeBi('12', 'number')).toBeUndefined();
    expect(retypeBi('1e-7', 'number')).toBeUndefined();
    expect(retypeBi('12.0', 'integer')).toBeUndefined();
  });

  it('heads a column "Name (unit)", and a date-time "(UTC)" unless its name says so', () => {
    expect(biHeader({ name: 'Pressure', unit: 'psia', type: 'number' })).toBe('Pressure (psia)');
    expect(biHeader({ name: 'reading time', unit: null, type: 'datetime' })).toBe('reading time (UTC)');
    expect(biHeader({ name: 'Time UTC', unit: null, type: 'datetime' })).toBe('Time UTC');
    expect(biHeader({ name: 'time (utc)', unit: null, type: 'datetime' })).toBe('time (utc)');
    expect(biHeader({ name: 'Day', unit: null, type: 'date' })).toBe('Day');
  });

  it('writes M text literals that stay on their line and start no escape', () => {
    expect(mText('Rate (m3/d)')).toBe('"Rate (m3/d)"');
    expect(mText('say "hi"')).toBe('"say ""hi"""');
    expect(mText('a#(b')).toBe('"a#(#)(b"');
    expect(mText('a#b')).toBe('"a#b"');
    expect(mText('one\r\ntwo\tthree')).toBe('"one#(cr)#(lf)two#(tab)three"');
    expect(mText('\u0001\u2028é😀')).toBe('"#(0001)#(2028)é😀"');
  });
});

describe('the Power BI and Tableau export', () => {
  it('passes every read-back check, the field list and the script included', async () => {
    const result = await biExport();
    expect(failing(result.validation.checks)).toEqual([]);
    expect(result.ok).toBe(true);
    const ids = result.validation.checks.map((c) => `${c.id} ${c.file ?? ''}`);
    for (const id of [
      'RB-OPEN data.csv',
      'RB-CSV-ENCODING data.csv',
      'RB-HEADER data.csv',
      'RB-ROWS data.csv',
      'RB-VALUES data.csv',
      'RB-BI-FIELDS fields.csv',
      'RB-BI-SCRIPT data.pq',
      'RB-BI-FIELDS package:fields.csv',
      'RB-BI-SCRIPT package:data.pq',
    ]) {
      expect(ids, id).toContain(id);
    }
    expect(result.manifest.profile).toBe('bi');
    expect(result.manifest.files.filter((f) => f.role === 'data').map((f) => f.path)).toEqual([
      'data.csv',
      'fields.csv',
      'data.pq',
    ]);
  });

  it('writes data.csv in the forms both tools read', async () => {
    const zip = readZip((await biExport()).bytes as Uint8Array);
    const bytes = zip.read('data.csv');
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = zip
      .readText('data.csv')
      .replace(/^\uFEFF/, '')
      .split('\r\n');
    expect(lines[0]).toBe('well_id,date,reading time (UTC),Pressure (psia),Choke,lat,lon,Online,Note');
    expect(lines[1]).toBe(
      'NS-A01,2026-01-01,2026-01-01 06:00:00,1205.3,32,57.4802,1.7501,true,"normal, ""steady"" flow"',
    );
    expect(lines[2]).toBe('NS-A02,2026-01-01,2026-01-01 06:15:30.250,0.30000000000000004,28,57.51,1.8,false,');
    expect(lines[4]).toMatch(/^NS-A01,2026-01-02,2026-01-02 06:00:00,1000000000000000000000\.0,34,-33\.9,151\.2,true,/);
  });

  it('writes the field list and a Power Query script with every column and its type', async () => {
    const zip = readZip((await biExport()).bytes as Uint8Array);
    const fields = zip
      .readText('fields.csv')
      .replace(/^\uFEFF/, '')
      .split('\r\n');
    expect(fields[0]).toBe(BI_FIELDS_HEADER.join(','));
    expect(fields[1]).toBe('well_id,well_id,,string,Text,String,');
    expect(fields[3]).toBe('reading time (UTC),reading time,,datetime,Date/time,Date & Time,');
    expect(fields[4]).toBe('Pressure (psia),Pressure,psia,number,Decimal number,Number (decimal),');
    expect(fields[5]).toBe('Choke,Choke,,integer,Whole number,Number (whole),');
    expect(fields[6]).toBe('lat,lat,,number,Decimal number,Number (decimal),Latitude');
    expect(fields[7]).toBe('lon,lon,,number,Decimal number,Number (decimal),Longitude');
    const script = zip.readText('data.pq').replace(/^\uFEFF/, '');
    expect(script).toBe(powerQuery(biColumns(view.schema.columns)));
    expect(script).toContain(
      'Source = Csv.Document(File.Contents(Folder & "data.csv"), [Delimiter = ",", Columns = 9, Encoding = 65001, QuoteStyle = QuoteStyle.Csv]),',
    );
    expect(script).toContain('            {"reading time (UTC)", type datetime},\r\n');
    expect(script).toContain('            {"Choke", Int64.Type},\r\n');
    expect(script).toContain('            {"Note", type text}\r\n        },\r\n        "en-US"\r\n');
    const readme = zip.readText('README.txt');
    expect(readme).toContain('POWER BI AND TABLEAU');
    expect(readme).toContain('Paste data.pq there');
  });

  it('never neutralises formulas, and the manifest says so', async () => {
    const result = await buildExport(inputOf(view, { profile: 'bi', neutralizeFormulas: true }), CTX);
    expect(result.ok).toBe(true);
    expect(result.manifest.options).toEqual({ neutralizeFormulas: false });
    expect(readZip(result.bytes as Uint8Array).readText('README.txt')).not.toContain('Formulas: neutralised');
  });

  it('reads back a script whose headers need every escape', async () => {
    const tricky = viewOf(
      datasetOf(
        [
          { name: 'say "hi" #(x)', type: 'string', role: 'text' },
          { name: 'two\nlines', type: 'number', role: 'measure', unit: 'm3/d' },
        ],
        [['a', 1.5]],
        null,
      ),
    );
    const result = await buildExport(inputOf(tricky, { profile: 'bi' }), CTX);
    expect(failing(result.validation.checks)).toEqual([]);
    const script = readZip(result.bytes as Uint8Array).readText('data.pq');
    expect(script).toContain('{"say ""hi"" #(#)(x)", type text},');
    expect(script).toContain('{"two#(lf)lines (m3/d)", type number}');
  });

  it('is refused when Power BI would take two headers for one column', () => {
    const clash = viewOf(
      datasetOf(
        [
          { name: 'Rate', type: 'number', role: 'measure' },
          { name: 'rate', type: 'number', role: 'measure' },
        ],
        [[1, 2]],
        null,
      ),
    );
    const plan = planExport(clash, 'bi', null);
    expect(plan.available).toBe(false);
    expect(plan.reason?.text).toBe(
      'The columns Rate and rate would both be headed rate in Power BI, which does not tell upper from lower case in column names.',
    );
    expect(plan.fix?.text).toBe('Rename one of the two columns, or export as CSV.');
    const unit = viewOf(
      datasetOf(
        [
          { name: 'A (m3)', type: 'number', role: 'measure' },
          { name: 'A', type: 'number', role: 'measure', unit: 'm3' },
        ],
        [[1, 2]],
        null,
      ),
    );
    expect(planExport(unit, 'bi', null).available).toBe(false);
    expect(planExport(view, 'bi', null)).toMatchObject({ available: true, substitutions: [] });
  });
});

describe('fault injection in the Power BI and Tableau export', () => {
  it('a decimal written without its point fails RB-VALUES', async () => {
    const writers: ExportWriters = {
      ...DEFAULT_WRITERS,
      bi: (h, rows) =>
        DEFAULT_WRITERS.bi(
          h,
          h[0] === 'Column' ? rows : [...rows].map((r, i) => (i === 3 ? r.map((v, j) => (j === 3 ? '1e+21' : v)) : r)),
        ),
    };
    const result = await biExport(writers);
    expect(result.ok).toBe(false);
    expect(result.bytes).toBeUndefined();
    expect(failing(result.validation.checks)).toEqual(['RB-VALUES']);
  });

  it('a file without its byte-order mark fails RB-CSV-ENCODING', async () => {
    const writers: ExportWriters = { ...DEFAULT_WRITERS, bi: (h, rows) => DEFAULT_WRITERS.csv([...h], rows) };
    const result = await biExport(writers);
    expect(failing(result.validation.checks)).toEqual(['RB-CSV-ENCODING', 'RB-BI-FIELDS']);
  });

  it('a field list with a wrong type fails RB-BI-FIELDS', async () => {
    const writers: ExportWriters = {
      ...DEFAULT_WRITERS,
      bi: (h, rows) =>
        DEFAULT_WRITERS.bi(
          h,
          h[0] === 'Column'
            ? [...rows].map((r) => (r[0] === 'Choke' ? [...r.slice(0, 4), 'Text', ...r.slice(5)] : r))
            : rows,
        ),
    };
    const result = await biExport(writers);
    expect(failing(result.validation.checks)).toEqual(['RB-BI-FIELDS']);
    expect(result.validation.checks.find((c) => !c.ok)?.detail).toContain('Row 5 of the field list');
  });

  it('a script that types a column wrongly or leaves one out fails RB-BI-SCRIPT', async () => {
    for (const [from, to, says] of [
      ['{"Choke", Int64.Type}', '{"Choke", type number}', 'the type type number'],
      ['            {"Online", type logical},\r\n', '', 'reads 9 columns and types 8'],
      ['"en-US"', '"de-DE"', 'de-DE'],
      ['Encoding = 65001', 'Encoding = 1252', 'the code page 1252'],
      ['in\r\n    Typed', 'in\r\n    Headers', '"Headers" where Typed was expected'],
    ] as const) {
      const writers: ExportWriters = {
        ...DEFAULT_WRITERS,
        script: (text) => DEFAULT_WRITERS.script(text.replace(from, to)),
      };
      const result = await biExport(writers);
      expect(failing(result.validation.checks), from).toEqual(['RB-BI-SCRIPT']);
      expect(result.validation.checks.find((c) => !c.ok)?.detail, from).toContain(says);
    }
  });

  it('a hand-written file read back with the profile reader', () => {
    const columns = biColumns(view.schema.columns.slice(0, 1));
    const shape = expectedShape(view, ['c0']);
    const csv = new TextEncoder().encode('\uFEFFwell_id\r\nNS-A01\r\nNS-A02\r\nNS-A03\r\nNS-A01\r\n');
    const checks = readBack.bi({ csv, fields: undefined, script: undefined }, shape, 'data.csv', { columns });
    expect(failing(checks)).toEqual(['RB-BI-FIELDS', 'RB-BI-SCRIPT']);
    expect(checks.find((c) => c.id === 'RB-BI-SCRIPT')).toMatchObject({
      file: 'data.pq',
      detail: 'The package has no Power Query script.',
    });
  });
});
