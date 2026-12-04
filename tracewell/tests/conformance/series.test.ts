/**
 * Charts (FR-MAP-01, SAD decision D-31): the points getSeries gives for dates, date-times and
 * numbers along x; rows ordered by x and then row ID; missing numbers counted and breaking the
 * line; ranges; each span's first, least, greatest and last point once a column has more than four
 * numbers per span, checked against a plain statement of that rule; and every refusal.
 */
import { expect } from 'vitest';
import type { DatasetSummary, SeriesLine, SeriesWindow } from '@tw/model';
import type { EngineClient } from '@tw/engine-api';
import { defineConformance, newProject } from './harness';

const SMALL = [
  'well,when,day,depth,rate (m3/d),pressure (bar),label',
  'A,2026-01-01T00:00:00Z,2026-01-03,10,5,100,a',
  'A,2026-01-01T06:00:00Z,2026-01-01,30,,101,b',
  'B,2026-01-01T03:00:00Z,2026-01-02,20,7,99,c',
  'B,,2026-01-02,40,9,,d',
  'C,2026-01-01T06:00:00Z,,50,<0.5,98,e',
  'C,2026-01-01T12:00:00Z,2026-01-04,60,4,97,f',
].join('\n');

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const DAY = (d: number) => Date.UTC(2026, 0, d);

async function importText(engine: EngineClient, name: string, text: string): Promise<DatasetSummary> {
  const bytes = new TextEncoder().encode(text);
  return engine.awaitJob<DatasetSummary>(await engine.importFile({ kind: 'bytes', bytes, name }));
}

async function refusal(run: () => Promise<unknown>): Promise<unknown> {
  return run().then(
    () => 'no refusal',
    (e: { code: string; message: string; fix: string }) => ({ code: e.code, message: e.message, fix: e.fix }),
  );
}

/** The rule of decision D-31, stated plainly: what a column keeps of rows [x, rowId, y | null]. */
function reference(
  rows: [number, number, number | null][],
  buckets: number,
  domain: [number, number],
): Pick<SeriesLine, 'x' | 'y' | 'rowIds' | 'breaks' | 'missing'> {
  const sorted = [...rows].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const present = sorted.map((r, p) => ({ p, x: r[0], rowId: r[1], y: r[2] })).filter((r) => r.y !== null);
  let keep = present;
  if (present.length > 4 * buckets) {
    const [lo, hi] = domain;
    const spanOf = (x: number) =>
      hi > lo ? Math.min(buckets - 1, Math.max(0, Math.floor(((x - lo) / (hi - lo)) * buckets))) : 0;
    const chosen = new Set<number>();
    for (let b = 0; b < buckets; b++) {
      const inSpan = present.filter((r) => spanOf(r.x) === b);
      if (inSpan.length === 0) continue;
      const least = inSpan.reduce((m, r) => ((r.y as number) < (m.y as number) ? r : m));
      const most = inSpan.reduce((m, r) => ((r.y as number) > (m.y as number) ? r : m));
      for (const r of [inSpan[0], least, most, inSpan[inSpan.length - 1]]) if (r !== undefined) chosen.add(r.p);
    }
    keep = present.filter((r) => chosen.has(r.p));
  }
  const missingBetween = (a: number, b: number) => sorted.slice(a + 1, b).some((r) => r[2] === null);
  return {
    missing: sorted.length - present.length,
    x: keep.map((r) => r.x),
    y: keep.map((r) => r.y as number),
    rowIds: keep.map((r) => r.rowId),
    breaks: keep.flatMap((r, k) => (k > 0 && missingBetween((keep[k - 1] as { p: number }).p, r.p) ? [k] : [])),
  };
}

function lines(w: SeriesWindow): Pick<SeriesLine, 'x' | 'y' | 'rowIds' | 'breaks' | 'missing'>[] {
  return w.series.map(({ x, y, rowIds, breaks, missing }) => ({ x, y, rowIds, breaks, missing }));
}

defineConformance('charts: orders, counts, breaks, ranges and spans as decision D-31 states', async (engine) => {
  await newProject(engine);
  const ds = await importText(engine, 'chart.csv', SMALL);
  const schema = await engine.getSchema(ds.id);
  const id = (name: string) => schema.columns.find((c) => c.name === name)?.id as string;
  const [when, day, depth, rate, pressure, label] = ['when', 'day', 'depth', 'rate', 'pressure', 'label'].map(id) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const series = (x: string, y: string[], extra: { buckets?: number; range?: [number, number] } = {}) =>
    engine.getSeries({ datasetId: ds.id, stage: 'working', x, y, ...extra });

  // Date-times: the row with no time is not placed; the two at 06:00 are a repeat.
  const byTime = await series(when, [rate, pressure]);
  expect(byTime).toMatchObject({
    datasetId: ds.id,
    stage: 'working',
    x: { columnId: when, name: 'when', type: 'datetime', unit: null },
    rows: 6,
    placed: 5,
    matched: 5,
    extent: [T0, T0 + 12 * HOUR],
    buckets: 1000,
    decimated: false,
    repeats: true,
  });
  expect(byTime.series.map((s) => [s.columnId, s.name, s.unit])).toEqual([
    [rate, 'rate', 'm3/d'],
    [pressure, 'pressure', 'bar'],
  ]);
  // The empty rate and the text '<0.5' are missing, and the line breaks across them.
  expect(lines(byTime)).toEqual([
    { missing: 2, x: [T0, T0 + 3 * HOUR, T0 + 12 * HOUR], y: [5, 7, 4], rowIds: [0, 2, 5], breaks: [2] },
    {
      missing: 0,
      x: [T0, T0 + 3 * HOUR, T0 + 6 * HOUR, T0 + 6 * HOUR, T0 + 12 * HOUR],
      y: [100, 99, 101, 98, 97],
      rowIds: [0, 2, 1, 4, 5],
      breaks: [],
    },
  ]);

  // Dates: milliseconds at midnight UTC; a missing number before the first point breaks nothing.
  const byDay = await series(day, [rate]);
  expect(byDay).toMatchObject({ x: { type: 'date' }, placed: 5, matched: 5, extent: [DAY(1), DAY(4)], repeats: true });
  expect(lines(byDay)).toEqual([
    { missing: 1, x: [DAY(2), DAY(2), DAY(3), DAY(4)], y: [7, 9, 5, 4], rowIds: [2, 3, 0, 5], breaks: [] },
  ]);

  // Numbers, in a range with both ends included.
  const byDepth = await series(depth, [rate, pressure], { range: [20, 40] });
  // The extent is every placed row's, in the range or not.
  expect(byDepth).toMatchObject({ placed: 6, matched: 3, extent: [10, 60], repeats: false });
  expect(lines(byDepth)).toEqual([
    { missing: 1, x: [20, 40], y: [7, 9], rowIds: [2, 3], breaks: [1] },
    { missing: 1, x: [20, 30], y: [99, 101], rowIds: [2, 1], breaks: [] },
  ]);
  expect(await series(depth, [rate], { range: [61, 70] })).toMatchObject({ matched: 0, extent: [10, 60] });

  // One span for five pressures: its first, greatest and last (the least is the last).
  const one = await series(when, [rate, pressure], { buckets: 1 });
  expect(one.decimated).toBe(true);
  expect(lines(one)[1]).toEqual({
    missing: 0,
    x: [T0, T0 + 6 * HOUR, T0 + 12 * HOUR],
    y: [100, 101, 97],
    rowIds: [0, 1, 5],
    breaks: [],
  });
  expect(lines(one)[0]?.rowIds).toEqual([0, 2, 5]);

  // The output stage, after a filter.
  await engine.awaitJob(
    await engine.applyStep(
      ds.id,
      { kind: 'filter', predicate: { column: depth, op: 'ge', value: 30 } },
      'Deep rows only',
    ),
  );
  const output = await engine.getSeries({ datasetId: ds.id, stage: 'output', x: depth, y: [pressure] });
  expect(output).toMatchObject({ stage: 'output', rows: 4, placed: 4, matched: 4 });
  expect(lines(output)).toEqual([{ missing: 1, x: [30, 50, 60], y: [101, 98, 97], rowIds: [1, 4, 5], breaks: [1] }]);

  // A longer series against the plain statement of the rule: shuffled, repeated and missing x and y.
  const n = 400;
  const text = ['k,x,y,z'];
  const rows: [number, number, number | null, number | null][] = [];
  for (let i = 0; i < n; i++) {
    const x = (i * 7919) % 97 === 3 ? null : ((i * 37) % 211) + (i % 5 === 0 ? 0.5 : 0);
    const y = i % 13 === 0 ? null : Math.round(Math.sin(i / 7) * 1000) / 10;
    const z = i % 29 === 0 ? null : (i * 101) % 17;
    text.push(`${i},${x ?? ''},${y ?? ''},${z ?? ''}`);
    if (x !== null) rows.push([x, i, y, z]);
  }
  const long = await importText(engine, 'long.csv', text.join('\n'));
  const longSchema = await engine.getSchema(long.id);
  const col = (name: string) => longSchema.columns.find((c) => c.name === name)?.id as string;
  for (const [buckets, range] of [
    [1, undefined],
    [2, undefined],
    [3, undefined],
    [7, undefined],
    [50, undefined],
    [1000, undefined],
    [5, [10, 150]],
    [9, [-50, 400]],
  ] as [number, [number, number] | undefined][]) {
    const w = await engine.getSeries({
      datasetId: long.id,
      stage: 'working',
      x: col('x'),
      y: [col('y'), col('z')],
      buckets,
      ...(range === undefined ? {} : { range }),
    });
    const matched = rows.filter((r) => range === undefined || (r[0] >= range[0] && r[0] <= range[1]));
    const xs = matched.map((r) => r[0]);
    const domain: [number, number] = range ?? [Math.min(...xs), Math.max(...xs)];
    expect(w.matched, `buckets ${buckets}`).toBe(matched.length);
    expect(w.placed).toBe(rows.length);
    expect(w.extent).toEqual([Math.min(...rows.map((r) => r[0])), Math.max(...rows.map((r) => r[0]))]);
    expect(lines(w), `buckets ${buckets}, range ${String(range)}`).toEqual([
      reference(
        matched.map((r) => [r[0], r[1], r[2]]),
        buckets,
        domain,
      ),
      reference(
        matched.map((r) => [r[0], r[1], r[3]]),
        buckets,
        domain,
      ),
    ]);
    expect(w.decimated).toBe(w.series.some((s) => s.x.length < matched.length - s.missing));
  }

  // Every refusal, with what to do about it.
  const ask = (q: Record<string, unknown>) =>
    refusal(() => engine.getSeries({ datasetId: ds.id, stage: 'working', x: when, y: [rate], ...q } as never));
  expect(await ask({ datasetId: 'd9' })).toMatchObject({
    code: 'NOT_FOUND',
    message: 'There is no dataset d9 in this project.',
  });
  expect(await ask({ stage: 'final' })).toEqual({
    code: 'INVALID_INPUT',
    message: 'The stage final does not exist.',
    fix: "Ask for the 'working' or the 'output' stage.",
  });
  expect(await ask({ x: 'c99' })).toEqual({
    code: 'NOT_FOUND',
    message: `Dataset ${ds.id} has no column c99 at this stage.`,
    fix: 'Choose a listed column.',
  });
  expect(await ask({ x: undefined })).toEqual({
    code: 'INVALID_INPUT',
    message: 'The x axis needs a column ID; it was undefined.',
    fix: 'Choose a date, date-time or number column for the x axis.',
  });
  expect(await ask({ x: 7 })).toMatchObject({ message: 'The x axis needs a column ID; it was 7.' });
  expect(await ask({ x: label })).toEqual({
    code: 'INVALID_INPUT',
    message: 'The column label is of type string; the x axis needs a date, date-time or number column.',
    fix: 'Choose a date, date-time or number column for the x axis.',
  });
  expect(await ask({ y: [] })).toEqual({
    code: 'INVALID_INPUT',
    message: 'A chart plots 1 to 6 columns, named by their IDs; it was asked for [].',
    fix: 'Choose 1 to 6 number columns to plot.',
  });
  expect(await ask({ y: [rate, rate, rate, rate, rate, rate, rate] })).toMatchObject({
    message: `A chart plots 1 to 6 columns, named by their IDs; it was asked for ${JSON.stringify(Array(7).fill(rate))}.`,
  });
  expect(await ask({ y: undefined })).toMatchObject({
    message: 'A chart plots 1 to 6 columns, named by their IDs; it was asked for undefined.',
  });
  expect(await ask({ y: [rate, 3] })).toMatchObject({
    message: `A chart plots 1 to 6 columns, named by their IDs; it was asked for ["${rate}",3].`,
  });
  expect(await ask({ y: [rate, 'c99'] })).toMatchObject({
    code: 'NOT_FOUND',
    message: `Dataset ${ds.id} has no column c99 at this stage.`,
  });
  expect(await ask({ y: [day] })).toEqual({
    code: 'INVALID_INPUT',
    message: 'The column day is of type date; only whole-number and number columns can be plotted.',
    fix: 'Choose number columns to plot.',
  });
  expect(await ask({ y: [rate, pressure, rate] })).toEqual({
    code: 'INVALID_INPUT',
    message: 'The column rate is plotted twice.',
    fix: 'Plot each column once.',
  });
  for (const [buckets, shown] of [
    [0, '0'],
    [4097, '4097'],
    [1.5, '1.5'],
    [null, 'null'],
    ['9', '9'],
  ] as const) {
    expect(await ask({ buckets })).toEqual({
      code: 'INVALID_INPUT',
      message: `buckets must be a whole number from 1 to 4096; it was ${shown}.`,
      fix: 'Pass a number of buckets from 1 to 4096.',
    });
  }
  for (const [range, shown] of [
    [[2, 1], '[2,1]'],
    [[0], '[0]'],
    [null, 'null'],
    [[0, '9'], '[0,"9"]'],
  ] as const) {
    expect(await ask({ range })).toEqual({
      code: 'INVALID_INPUT',
      message: `The range must be two finite numbers [from, to] with from ≤ to; it was ${shown}.`,
      fix: "Pass the range in the x column's values: numbers, or milliseconds since 1970 for dates and date-times.",
    });
  }
});
