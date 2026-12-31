/**
 * One pure function per check primitive (SAD section 8.3). Each scans the working view and returns
 * issue drafts; the semantics are written to translate one-to-one into the native engine's SQL.
 */
import {
  isBelowDetectionLimit,
  isGeometryCell,
  type CellValue,
  type CheckKind,
  type ColumnId,
  type ColumnSchema,
  type Geometry,
  type IssueDraft,
  type JsonValue,
  type Msg,
  type RowId,
  type RuleDef,
  type RulePack,
  textOf,
  tx,
  typeWord,
} from '@tw/model';
import {
  bboxContains,
  bboxIntersectsGeometry,
  geometryInRange,
  geometryProblems,
  likelySwapped,
  positionsOf,
} from '@tw/geo';
import {
  FIRST_UNIT_NAMES,
  clockChangesBetween,
  physicalBounds,
  qualityLevel,
  qualityText,
  splitValueUnit,
  utcOffsetName,
} from '@tw/units';
import type { ColumnData, View } from '@tw/table';
import type { RuleContext } from './context';
import { flatlineRuns, hampelOutliers } from './hampel';
import { ruleText, THE_DATASET, type MessageVar } from './message';
import {
  columnValues,
  groupsInFileOrder,
  keyOf,
  median,
  seriesColumns,
  sortedByTime,
  type SeriesColumns,
  type TimedRow,
} from './series';

export type CheckFn = (rule: RuleDef, pack: RulePack, columns: ColumnSchema[], ctx: RuleContext) => IssueDraft[];

const WGS84 = new Set(['OGC:CRS84', 'EPSG:4326']);

// ---------------------------------------------------------------------------------------------
// Draft construction

interface DraftOptions {
  columns: ColumnSchema[];
  scope: IssueDraft['scope'];
  rows?: Iterable<RowId>;
  vars?: Record<string, MessageVar>;
  detail?: Record<string, JsonValue>;
}

function draft(rule: RuleDef, pack: RulePack, view: View, o: DraftOptions): IssueDraft {
  const rows = [...new Set(o.rows ?? [])].sort((a, b) => a - b);
  const first = o.columns[0];
  const vars = {
    column: first?.name ?? THE_DATASET,
    count: rows.length,
    unit: first?.unit.value ?? '',
    detail: '',
    ...o.vars,
  };
  const message = ruleText(rule.message, vars);
  return {
    ruleId: rule.id,
    ruleVersion: rule.version,
    packId: pack.id,
    severity: rule.severity,
    category: rule.category,
    datasetId: view.schema.datasetId,
    columns: o.columns.map((c) => c.id),
    scope: o.scope,
    rows,
    message: message.text,
    messageText: textOf(message),
    ...(o.detail === undefined ? {} : { detail: o.detail }),
  };
}

/** One rows-scope draft per column that flagged anything. */
function perColumn(
  rule: RuleDef,
  pack: RulePack,
  columns: ColumnSchema[],
  ctx: RuleContext,
  scan: (c: ColumnSchema) => {
    rows: RowId[];
    vars?: Record<string, MessageVar>;
    detail?: Record<string, JsonValue>;
  },
): IssueDraft[] {
  const out: IssueDraft[] = [];
  for (const c of columns) {
    const found = scan(c);
    if (found.rows.length === 0) continue;
    out.push(
      draft(rule, pack, ctx.view, {
        columns: [c],
        scope: 'rows',
        rows: found.rows,
        ...(found.vars === undefined ? {} : { vars: found.vars }),
        ...(found.detail === undefined ? {} : { detail: found.detail }),
      }),
    );
  }
  return out;
}

function columnScope(
  rule: RuleDef,
  pack: RulePack,
  ctx: RuleContext,
  c: ColumnSchema,
  detail: string | Msg,
): IssueDraft {
  return draft(rule, pack, ctx.view, { columns: [c], scope: 'column', vars: { detail } });
}

// ---------------------------------------------------------------------------------------------
// Cell access

function visibleRows(view: View): RowId[] {
  const rows: RowId[] = [];
  for (let i = 0; i < view.rowCount; i++) rows.push(view.rowIdAt(i));
  return rows;
}

function baseColumn(view: View, c: ColumnId): ColumnData | null {
  return view.dataset.schema.columns.some((s) => s.id === c) ? view.dataset.column(c) : null;
}

/** The source text kept for a failed parse; an edited cell has none. */
function failedText(view: View, base: ColumnData | null, r: RowId, c: ColumnId): string | undefined {
  if (base === null || view.isEdited(r, c) || base.parseOk(r)) return undefined;
  return base.raw(r);
}

function markerOf(view: View, base: ColumnData | null, r: RowId, c: ColumnId): string | undefined {
  if (base === null || view.isEdited(r, c)) return undefined;
  return base.nullMarker(r);
}

/** A column type's name, as the views name it, kept for translation. */
function examples(values: Iterable<string>, max = 3): string {
  const unique = [...new Set(values)];
  const shown = unique.slice(0, max).map((v) => (v === '' ? '(empty)' : v));
  return unique.length > max ? `${shown.join(', ')}, …` : shown.join(', ');
}

// ---------------------------------------------------------------------------------------------
// Completeness, validity, uniqueness

const notNull: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(
    rule,
    pack,
    columns.filter((c) => c.type.value !== 'geometry'),
    ctx,
    (c) => {
      const base = baseColumn(ctx.view, c.id);
      const rows = visibleRows(ctx.view).filter(
        (r) => ctx.view.value(r, c.id) === null && failedText(ctx.view, base, r, c.id) === undefined,
      );
      return { rows };
    },
  );

const typeConformance: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const base = baseColumn(ctx.view, c.id);
    const texts: string[] = [];
    const rows = visibleRows(ctx.view).filter((r) => {
      const text = failedText(ctx.view, base, r, c.id);
      if (text === undefined || isBelowDetectionLimit(text)) return false;
      texts.push(text);
      return true;
    });
    return { rows, vars: { detail: typeWord(c.type.value) }, detail: { examples: examples(texts) } };
  });

const belowDetectionLimit: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const base = baseColumn(ctx.view, c.id);
    const texts: string[] = [];
    const rows = visibleRows(ctx.view).filter((r) => {
      const text = failedText(ctx.view, base, r, c.id);
      if (text === undefined || !isBelowDetectionLimit(text)) return false;
      texts.push(text);
      return true;
    });
    return { rows, vars: { detail: examples(texts) } };
  });

const nullMarker: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const base = baseColumn(ctx.view, c.id);
    const markers: string[] = [];
    const rows = visibleRows(ctx.view).filter((r) => {
      const m = markerOf(ctx.view, base, r, c.id);
      if (m === undefined || m === '') return false;
      markers.push(m);
      return true;
    });
    return { rows, vars: { detail: examples(markers) } };
  });

function rowKey(view: View, r: RowId): string {
  return JSON.stringify(
    view.schema.columns.map((c) => {
      const v = view.value(r, c.id);
      if (v !== null) return keyOf(v);
      const base = baseColumn(view, c.id);
      return ['raw', failedText(view, base, r, c.id) ?? markerOf(view, base, r, c.id) ?? null];
    }),
  );
}

function groupedRows(rows: RowId[], key: (r: RowId) => string | null): RowId[] {
  const groups = new Map<string, RowId[]>();
  for (const r of rows) {
    const k = key(r);
    if (k === null) continue;
    const g = groups.get(k);
    if (g === undefined) groups.set(k, [r]);
    else g.push(r);
  }
  return [...groups.values()].filter((g) => g.length > 1).flat();
}

const duplicateRows: CheckFn = (rule, pack, _columns, ctx) => {
  const rows = groupedRows(visibleRows(ctx.view), (r) => rowKey(ctx.view, r));
  return rows.length === 0 ? [] : [draft(rule, pack, ctx.view, { columns: [], scope: 'rows', rows })];
};

function timeKeyRows(view: View, s: SeriesColumns, withId: boolean): RowId[] {
  return groupedRows(visibleRows(view), (r) => {
    const t = view.value(r, s.time.id);
    if (t === null) return null;
    return withId && s.id !== null ? `${keyOf(view.value(r, s.id.id))}|${keyOf(t)}` : keyOf(t);
  });
}

const duplicateKey: CheckFn = (rule, pack, _columns, ctx) => {
  const s = seriesColumns(ctx.view);
  if (s === null || s.id === null) return [];
  const rows = timeKeyRows(ctx.view, s, true);
  if (rows.length === 0) return [];
  return [
    draft(rule, pack, ctx.view, {
      columns: [s.id, s.time],
      scope: 'rows',
      rows,
      vars: { detail: tx`${s.id.name} and ${s.time.name}` },
    }),
  ];
};

// ---------------------------------------------------------------------------------------------
// Ranges and units

const physicalRange: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const unit = c.unit.value;
    if (unit === null || c.quantity === null) return { rows: [] };
    const bounds = physicalBounds(c.quantity, unit);
    if (bounds === null || (bounds.min === undefined && bounds.max === undefined)) return { rows: [] };
    const rows = visibleRows(ctx.view).filter((r) => {
      const v = ctx.view.value(r, c.id);
      if (typeof v !== 'number') return false;
      return (bounds.min !== undefined && v < bounds.min) || (bounds.max !== undefined && v > bounds.max);
    });
    return {
      rows,
      vars: {
        unit,
        detail: limitsText(bounds.min, bounds.max),
        ...(bounds.min === undefined ? {} : { min: bounds.min }),
        ...(bounds.max === undefined ? {} : { max: bounds.max }),
      },
      detail: { source: bounds.source },
    };
  });

/** The physical limits a value broke, as a whole phrase for each case. */
function limitsText(min: number | undefined, max: number | undefined): Msg | string {
  if (min !== undefined && max !== undefined) return tx`minimum ${min}, maximum ${max}`;
  if (min !== undefined) return tx`minimum ${min}`;
  return max === undefined ? '' : tx`maximum ${max}`;
}

const unitKnown: CheckFn = (rule, pack, columns, ctx) =>
  columns.filter((c) => c.unit.value === null).map((c) => columnScope(rule, pack, ctx, c, ''));

/**
 * Cells are read by the unit names of the registry's first release (SAD decision D-53): every
 * release of a rule-pack so far was made with those, and a project's checks give the issues they gave.
 */
const unitConsistent: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const units: { row: RowId; code: string }[] = [];
    let present = 0;
    for (const r of visibleRows(ctx.view)) {
      const v = ctx.view.value(r, c.id);
      if (typeof v !== 'string' || v.trim() === '') continue;
      present++;
      const split = splitValueUnit(v, FIRST_UNIT_NAMES);
      if (split !== null) units.push({ row: r, code: split.unit.code });
    }
    // Only a column whose values mostly carry a unit is a column "of values with units".
    if (units.length < 2 || units.length * 2 < present) return { rows: [] };
    const counts = new Map<string, number>();
    for (const u of units) counts.set(u.code, (counts.get(u.code) ?? 0) + 1);
    let main = units[0]?.code ?? '';
    for (const [code, n] of counts) if (n > (counts.get(main) ?? 0)) main = code;
    const rows = units.filter((u) => u.code !== main).map((u) => u.row);
    const others = [...counts.keys()].filter((k) => k !== main);
    return { rows, vars: { detail: tx`mostly ${main}; also ${others.join(', ')}` } };
  });

// ---------------------------------------------------------------------------------------------
// Time

/** What a time was compared with: the rows of the same identifier, or the whole dataset without one. */
const withinSeries = (s: SeriesColumns): Msg => (s.id === null ? tx`in the dataset` : tx`for the same ${s.id.name}`);

const tsDuplicate: CheckFn = (rule, pack, _columns, ctx) => {
  const s = seriesColumns(ctx.view);
  if (s === null) return [];
  const rows = timeKeyRows(ctx.view, s, true);
  if (rows.length === 0) return [];
  return [
    draft(rule, pack, ctx.view, {
      columns: s.id === null ? [s.time] : [s.id, s.time],
      scope: 'rows',
      rows,
      vars: { detail: withinSeries(s) },
    }),
  ];
};

function seriesDraft(rule: RuleDef, pack: RulePack, ctx: RuleContext, s: SeriesColumns, rows: RowId[]): IssueDraft[] {
  if (rows.length === 0) return [];
  return [
    draft(rule, pack, ctx.view, {
      columns: s.id === null ? [s.time] : [s.id, s.time],
      scope: 'rows',
      rows,
      vars: { detail: withinSeries(s) },
    }),
  ];
}

const tsOrder: CheckFn = (rule, pack, _columns, ctx) => {
  const s = seriesColumns(ctx.view);
  if (s === null) return [];
  const rows: RowId[] = [];
  for (const g of groupsInFileOrder(ctx.view, s)) {
    for (let i = 1; i < g.length; i++) {
      const cur = g[i] as TimedRow;
      if (cur.t < (g[i - 1] as TimedRow).t) rows.push(cur.row);
    }
  }
  return seriesDraft(rule, pack, ctx, s, rows);
};

const tsGap: CheckFn = (rule, pack, _columns, ctx) => {
  if (rule.check.kind !== 'ts_gap') return [];
  const factor = rule.check.factor;
  const s = seriesColumns(ctx.view);
  if (s === null) return [];
  const rows: RowId[] = [];
  for (const g of groupsInFileOrder(ctx.view, s)) {
    const sorted = sortedByTime(g);
    const steps = sorted.slice(1).map((r, i) => r.t - (sorted[i] as TimedRow).t);
    const positive = steps.filter((d) => d > 0);
    if (positive.length === 0) continue;
    const m = median(positive);
    steps.forEach((d, i) => {
      if (d > 0 && d > factor * m) rows.push((sorted[i + 1] as TimedRow).row);
    });
  }
  return seriesDraft(rule, pack, ctx, s, rows);
};

/**
 * The step a series keeps: the median of its positive steps, when it has at least two and at least
 * half of them equal it; null for a series too short or too irregular to have one.
 */
function regularStep(steps: readonly number[]): number | null {
  const positive = steps.filter((d) => d > 0).sort((a, b) => a - b);
  if (positive.length < 2) return null;
  const mid = positive.length >> 1;
  const step = positive[mid] as number;
  if (positive.length % 2 === 0 && positive[mid - 1] !== step) return null;
  const same = positive.filter((d) => d === step).length;
  return 2 * same >= positive.length ? step : null;
}

/**
 * Times without a time zone that skip or repeat a stretch exactly where some zone's clocks change
 * (SAD decision D-47). A series that keeps a regular step d and has a step d + Δ (Δ ≠ 0) between
 * the local times a and b is flagged at b when some zone's clocks change by Δ at a local time in
 * (a, b − Δ]: read in that zone, the two times are d apart. The message names the pair of offsets
 * that most flagged steps match, then the one most zones keep, then the lowest.
 */
const clockChange: CheckFn = (rule, pack, _columns, ctx) => {
  const s = seriesColumns(ctx.view);
  if (s?.time.type.value !== 'datetime' || s.time.timezone?.assumed !== true) return [];
  const rows: RowId[] = [];
  const pairs = new Map<string, { lo: number; hi: number; steps: number; zones: Set<string> }>();
  for (const g of groupsInFileOrder(ctx.view, s)) {
    const steps = g.slice(1).map((r, i) => r.t - (g[i] as TimedRow).t);
    const step = regularStep(steps);
    if (step === null) continue;
    steps.forEach((delta, i) => {
      const shift = delta - step;
      if (shift === 0) return;
      const a = (g[i] as TimedRow).t;
      const b = (g[i + 1] as TimedRow).t;
      const changes = clockChangesBetween(shift, a, b - shift);
      if (changes.length === 0) return;
      rows.push((g[i + 1] as TimedRow).row);
      const seen = new Set<string>();
      for (const c of changes) {
        const lo = Math.min(c.before, c.after);
        const hi = Math.max(c.before, c.after);
        const key = `${lo} ${hi}`;
        let pair = pairs.get(key);
        if (pair === undefined) {
          pair = { lo, hi, steps: 0, zones: new Set() };
          pairs.set(key, pair);
        }
        if (!seen.has(key)) pair.steps++;
        seen.add(key);
        pair.zones.add(c.zone);
      }
    });
  }
  if (rows.length === 0) return [];
  const best = [...pairs.values()].sort(
    (x, y) => y.steps - x.steps || y.zones.size - x.zones.size || x.lo - y.lo || x.hi - y.hi,
  )[0];
  return [
    draft(rule, pack, ctx.view, {
      columns: s.id === null ? [s.time] : [s.id, s.time],
      scope: 'rows',
      rows,
      vars: {
        column: s.time.name,
        from: best === undefined ? '' : utcOffsetName(best.lo),
        to: best === undefined ? '' : utcOffsetName(best.hi),
      },
    }),
  ];
};

const tzSpecified: CheckFn = (rule, pack, columns, ctx) =>
  columns
    .filter((c) => c.type.value === 'datetime' && c.timezone?.assumed === true)
    .map((c) => columnScope(rule, pack, ctx, c, c.timezone?.value ?? ''));

const dateAmbiguous: CheckFn = (rule, pack, columns, ctx) =>
  columns
    .filter((c) => c.dateFormat?.assumed === true && (c.dateFormat.value === 'dmy' || c.dateFormat.value === 'mdy'))
    .map((c) => columnScope(rule, pack, ctx, c, c.dateFormat?.value === 'dmy' ? tx`day/month` : tx`month/day`));

function perSeriesColumn(
  rule: RuleDef,
  pack: RulePack,
  columns: ColumnSchema[],
  ctx: RuleContext,
  flag: (values: CellValue[]) => number[],
): IssueDraft[] {
  const s = seriesColumns(ctx.view);
  if (s === null) return [];
  const groups = groupsInFileOrder(ctx.view, s).map(sortedByTime);
  return perColumn(rule, pack, columns, ctx, (c) => {
    const rows: RowId[] = [];
    for (const g of groups) {
      const values = columnValues(ctx.view, g, c.id);
      for (const i of flag(values)) rows.push((g[i] as TimedRow).row);
    }
    return { rows };
  });
}

const flatline: CheckFn = (rule, pack, columns, ctx) => {
  if (rule.check.kind !== 'flatline') return [];
  const minRun = rule.check.minRun;
  return perSeriesColumn(rule, pack, columns, ctx, (values) =>
    flatlineRuns(values, minRun).flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, k) => a + k)),
  );
};

const spike: CheckFn = (rule, pack, columns, ctx) => {
  if (rule.check.kind !== 'spike') return [];
  const { window, k } = rule.check;
  return perSeriesColumn(rule, pack, columns, ctx, (values) =>
    hampelOutliers(
      values.map((v) => (typeof v === 'number' ? v : null)),
      window,
      k,
    ),
  );
};

// ---------------------------------------------------------------------------------------------
// Spatial

function geometryOf(v: CellValue): Geometry | null {
  return isGeometryCell(v) ? v.geometry : null;
}

function validGeometry(g: Geometry): boolean {
  return geometryProblems(g).every((p) => p.code === 'SKIPPED_TOO_LARGE');
}

function isWgs84(view: View): boolean {
  const crs = view.schema.crs;
  return crs !== null && WGS84.has(crs.value.code);
}

interface LatLon {
  lat: ColumnSchema;
  lon: ColumnSchema;
}

function latLonColumns(view: View): LatLon | null {
  const lat = view.schema.columns.find((c) => c.role.value === 'latitude');
  const lon = view.schema.columns.find((c) => c.role.value === 'longitude');
  return lat === undefined || lon === undefined ? null : { lat, lon };
}

function numberOrNull(v: CellValue): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function geometryColumn(view: View): ColumnSchema | null {
  const id = view.schema.geometryColumn;
  return id === null ? null : (view.schema.columns.find((c) => c.id === id) ?? null);
}

function spatialColumns(view: View): ColumnSchema[] {
  const g = geometryColumn(view);
  const ll = latLonColumns(view);
  return [...(g === null ? [] : [g]), ...(ll === null ? [] : [ll.lat, ll.lon])];
}

const geometryValid: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => {
    const codes: string[] = [];
    const rows = visibleRows(ctx.view).filter((r) => {
      const g = geometryOf(ctx.view.value(r, c.id));
      if (g === null) return false;
      const problems = geometryProblems(g).filter((p) => p.code !== 'SKIPPED_TOO_LARGE');
      codes.push(...problems.map((p) => p.code));
      return problems.length > 0;
    });
    return { rows, vars: { detail: examples(codes, 4) } };
  });

const geometryPresent: CheckFn = (rule, pack, columns, ctx) =>
  perColumn(rule, pack, columns, ctx, (c) => ({
    rows: visibleRows(ctx.view).filter((r) => ctx.view.value(r, c.id) === null),
  }));

function spatialRows(
  view: View,
  test: { geometry(g: Geometry): boolean; point(lon: number | null, lat: number | null): boolean },
): RowId[] {
  const g = geometryColumn(view);
  const ll = latLonColumns(view);
  return visibleRows(view).filter((r) => {
    if (g !== null) {
      const geom = geometryOf(view.value(r, g.id));
      if (geom !== null && test.geometry(geom)) return true;
    }
    if (ll !== null) {
      const lat = numberOrNull(view.value(r, ll.lat.id));
      const lon = numberOrNull(view.value(r, ll.lon.id));
      if ((lat !== null || lon !== null) && test.point(lon, lat)) return true;
    }
    return false;
  });
}

function spatialDraft(rule: RuleDef, pack: RulePack, ctx: RuleContext, rows: RowId[]): IssueDraft[] {
  if (rows.length === 0) return [];
  return [draft(rule, pack, ctx.view, { columns: spatialColumns(ctx.view), scope: 'rows', rows })];
}

const coordRange: CheckFn = (rule, pack, _columns, ctx) => {
  if (!isWgs84(ctx.view)) return [];
  const rows = spatialRows(ctx.view, {
    geometry: (g) => validGeometry(g) && !geometryInRange(g),
    point: (lon, lat) => (lat !== null && Math.abs(lat) > 90) || (lon !== null && Math.abs(lon) > 180),
  });
  return spatialDraft(rule, pack, ctx, rows);
};

const latlonSwapped: CheckFn = (rule, pack, _columns, ctx) => {
  if (!isWgs84(ctx.view)) return [];
  const area = { projectArea: ctx.projectArea };
  const rows = spatialRows(ctx.view, {
    geometry: (g) =>
      validGeometry(g) && [...positionsOf(g)].some(([lon, lat]) => likelySwapped(lon ?? NaN, lat ?? NaN, area)),
    point: (lon, lat) => lon !== null && lat !== null && likelySwapped(lon, lat, area),
  });
  return spatialDraft(rule, pack, ctx, rows);
};

const crsWgs84: CheckFn = (rule, pack, _columns, ctx) => {
  const crs = ctx.view.schema.crs;
  if (crs === null || WGS84.has(crs.value.code)) return [];
  const label = crs.value.code === 'unknown' ? tx`an undeclared coordinate system` : crs.value.code;
  return [
    draft(rule, pack, ctx.view, {
      columns: spatialColumns(ctx.view),
      scope: 'dataset',
      vars: { detail: label },
      detail: { crs: crs.value.code },
    }),
  ];
};

const withinArea: CheckFn = (rule, pack, _columns, ctx) => {
  const area = ctx.projectArea;
  if (area === null || !isWgs84(ctx.view)) return [];
  const rows = spatialRows(ctx.view, {
    geometry: (g) => validGeometry(g) && !bboxIntersectsGeometry(area, g),
    point: (lon, lat) => lon !== null && lat !== null && !bboxContains(area, lon, lat),
  });
  return spatialDraft(rule, pack, ctx, rows);
};

// ---------------------------------------------------------------------------------------------
// Import notes

function rowsAtLocations(view: View, locs: Set<number>): RowId[] {
  const rows: RowId[] = [];
  for (let r = 0; r < view.dataset.rowCount; r++) if (locs.has(view.dataset.srcLoc(r))) rows.push(r);
  return rows;
}

const importNote: CheckFn = (rule, pack, _columns, ctx) => {
  if (rule.check.kind !== 'import_note') return [];
  const code = rule.check.code;
  if (code === 'TW-IMP-005') {
    if (ctx.assumptions.length === 0) return [];
    return [
      draft(rule, pack, ctx.view, {
        columns: [],
        scope: 'dataset',
        vars: { count: ctx.assumptions.length },
        detail: { assumptions: ctx.assumptions.map((a) => `${a.columnId ?? 'dataset'}.${a.property}`) },
      }),
    ];
  }
  const notes = ctx.importNotes.filter((n) => n.code === code);
  if (notes.length === 0) return [];
  if (code === 'TW-IMP-001') {
    const locs = new Set(notes.flatMap((n) => (n.srcLoc === undefined ? [] : [n.srcLoc])));
    const rows = rowsAtLocations(ctx.view, locs);
    return [draft(rule, pack, ctx.view, { columns: [], scope: 'rows', rows })];
  }
  const detail = notes.map((n) => n.message).join(' ');
  return [
    draft(rule, pack, ctx.view, { columns: [], scope: 'dataset', vars: { detail }, detail: { notes: notes.length } }),
  ];
};

// ---------------------------------------------------------------------------------------------
// The quality of each reading, as its source recorded it (SAD decision D-49)

/**
 * Rows whose quality column marks their reading bad, or uncertain: an OPC DA quality by its two
 * highest bits, a quality word by the word it starts with. Any other value counts as bad, since
 * nothing says the reading is good; an empty cell says nothing and is left to TW-DQ-001.
 */
const sourceQuality: CheckFn = (rule, pack, columns, ctx) => {
  if (rule.check.kind !== 'source_quality') return [];
  const level = rule.check.level;
  return perColumn(rule, pack, columns, ctx, (c) => {
    const shown: string[] = [];
    const rows = visibleRows(ctx.view).filter((r) => {
      const v = ctx.view.value(r, c.id);
      if (v === null || isGeometryCell(v) || (qualityLevel(v) ?? 'bad') !== level) return false;
      shown.push(qualityText(v));
      return true;
    });
    return { rows, vars: { detail: examples(shown) } };
  });
};

const systemOnly: CheckFn = () => [];
/** A coverage rule looks at a reconciliation's sites, so a check run finds nothing by it (D-39). */
const coverageOnly: CheckFn = () => [];

export const CHECKS: Record<CheckKind, CheckFn> = {
  not_null: notNull,
  duplicate_rows: duplicateRows,
  duplicate_key: duplicateKey,
  type_conformance: typeConformance,
  below_detection_limit: belowDetectionLimit,
  physical_range: physicalRange,
  null_marker: nullMarker,
  unit_known: unitKnown,
  unit_consistent: unitConsistent,
  ts_duplicate: tsDuplicate,
  ts_order: tsOrder,
  ts_gap: tsGap,
  tz_specified: tzSpecified,
  date_ambiguous: dateAmbiguous,
  clock_change: clockChange,
  source_quality: sourceQuality,
  flatline,
  spike,
  geometry_valid: geometryValid,
  coord_range: coordRange,
  latlon_swapped: latlonSwapped,
  within_area: withinArea,
  crs_wgs84: crsWgs84,
  geometry_present: geometryPresent,
  import_note: importNote,
  system: systemOnly,
  site_sampling: coverageOnly,
  site_follow_up: coverageOnly,
  site_threshold: coverageOnly,
  site_screening: coverageOnly,
};
