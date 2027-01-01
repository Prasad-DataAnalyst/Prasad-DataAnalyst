/**
 * Process and Extract (SAD section 7.7): the working view holds the overlay, exclusions and unit
 * conversions, and is what checks run on; the output view adds filters and column selection, in
 * step order, and is what exports write. Steps never change the dataset; they build views over it.
 */
import {
  EngineError,
  userDetection,
  type ColumnId,
  type ColumnSchema,
  type ConversionMethod,
  type Conventions,
  type DatasetId,
  type BoilOffSummary,
  type EmissionSummary,
  type EngineErrorData,
  type GasSummary,
  type LngSummary,
  type LocalTimeSummary,
  type Step,
  type StepId,
  type StepInput,
  type StepPreview,
  type TableSchema,
  textOf,
  tx,
  typeWord,
  verbatim,
  type Msg,
} from '@tw/model';
import { CRS_REGISTRY_SOURCE, CRS_REGISTRY_VERSION, crsTransformer, type CrsTransformer } from '@tw/geo';
import { RowSet, View, type Dataset, type DerivedColumn, type Overlay } from '@tw/table';
import { applyConversion, checkConvertible, conversionMethod, getUnit } from '@tw/units';
import {
  calculatedColumnId,
  calculatedSchema,
  calculationColumns,
  describeCalculation,
  evaluateCalculation,
  validateCalculation,
  type CalculateStep,
} from './calculate';
import { describeGas, gasColumnId, gasDerived, gasPlanFor, gasSummary, requireCalculated, type GasStep } from './gas';
import { requireConventions } from './conventions';
import {
  boilOffColumnId,
  boilOffColumns,
  boilOffDerived,
  boilOffPlanFor,
  describeBoilOff,
  readBoilOff,
  requireBoilOff,
  type BoilOffStep,
} from './boil-off';
import {
  describeEmissions,
  emissionColumnId,
  emissionColumns,
  emissionDerived,
  emissionPlanFor,
  emissionSummary,
  requireEmissionsCalculated,
  type EmissionStep,
} from './emissions';
import {
  describeLng,
  lngColumnId,
  lngColumns,
  lngDerived,
  lngPlanFor,
  lngSummary,
  requireLngCalculated,
  type LngStep,
} from './lng';
import {
  describeJoin,
  joinKey,
  joinedColumnId,
  joinedSchemas,
  readJoin,
  unmatchedRows,
  validateJoin,
  type JoinSource,
  type JoinStep,
  type JoinTable,
} from './join';
import {
  describeLocalTime,
  localTimeColumnId,
  localTimeDerived,
  localTimePlanFor,
  localTimeSummary,
  readLocalTimesOf,
  requireReadable,
  type LocalTimeStep,
} from './localtime';
import { compilePredicate, describePredicate } from './predicate';
import {
  describeResample,
  requireNothingAfterResample,
  requireResampleTimes,
  resampledView,
  validateResample,
  type ResampleStep,
} from './resample';
import { transformGeometry } from './places';

export interface StepState {
  overlay: Overlay;
  excluded: RowSet;
  steps: Step[];
  /** What each recorded join keeps of its other dataset, by step. */
  joins?: ReadonlyMap<StepId, JoinTable>;
  /** The project's other datasets, for a join not recorded yet. */
  other?: (id: DatasetId) => JoinSource | undefined;
  /** The conventions the dataset works to, which a step not recorded yet must follow (FR-CNV-03). */
  conventions?: Conventions;
}

/** The table of a join: kept when it was recorded, read from the other dataset otherwise. */
function joinTableOf(st: Pick<StepState, 'joins' | 'other'>, step: JoinStep & { id: StepId }): JoinTable {
  const kept = st.joins?.get(step.id);
  if (kept !== undefined) return kept;
  const other = st.other?.(step.datasetId);
  if (other === undefined) {
    throw new EngineError(
      'NOT_FOUND',
      tx`There is no dataset ${String(step.datasetId)} in this project.`,
      tx`Choose a listed dataset.`,
    );
  }
  return readJoin(step, other);
}

type ConvertStep = Extract<StepInput, { kind: 'convert_unit' }>;
type CrsStep = Extract<StepInput, { kind: 'transform_crs' }>;

/** Steps that read and change the working view: every column, before any filter or selection. */
export function isWorkingStep(
  s: StepInput,
): s is
  ConvertStep | CrsStep | CalculateStep | JoinStep | LocalTimeStep | GasStep | LngStep | BoilOffStep | EmissionStep {
  return (
    s.kind === 'convert_unit' ||
    s.kind === 'transform_crs' ||
    s.kind === 'calculate' ||
    s.kind === 'join' ||
    s.kind === 'local_time' ||
    s.kind === 'gas_properties' ||
    s.kind === 'lng_energy' ||
    s.kind === 'boil_off' ||
    s.kind === 'cargo_emissions'
  );
}

export function derivedColumnId(columnId: ColumnId, toUnit: string): ColumnId {
  return `${columnId}~${toUnit.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function toErrorData(e: unknown): EngineErrorData {
  return EngineError.from(e).toData();
}

function findColumn(schema: TableSchema, id: ColumnId): ColumnSchema {
  const c = schema.columns.find((x) => x.id === id);
  if (c === undefined) {
    throw new EngineError('NOT_FOUND', tx`There is no column ${id} at this step.`, tx`Choose a listed column.`, {
      column: id,
    });
  }
  return c;
}

export function conversionFor(s: ConvertStep, schema: TableSchema): ConversionMethod {
  const c = findColumn(schema, s.columnId);
  if (c.type.value !== 'number' && c.type.value !== 'integer') {
    throw new EngineError(
      'INVALID_INPUT',
      tx`${c.name} holds ${typeWord(c.type.value)} values; only number columns can be converted.`,
      tx`Choose a numeric column, or change the column type first.`,
      { column: c.id },
    );
  }
  const from = c.unit.value;
  if (from === null) {
    throw new EngineError(
      'UNIT_UNKNOWN',
      tx`${c.name} has no unit, so it cannot be converted.`,
      tx`Set the column unit first.`,
      {
        column: c.id,
      },
    );
  }
  const check = checkConvertible(from, s.toUnit);
  if (!check.ok) throw new EngineError(check.code, check.message, check.fix, { from, to: s.toUnit });
  return conversionMethod(from, s.toUnit);
}

/** What a coordinate transformation reads: the geometry column, or the x and y columns. */
export interface CrsPlan {
  transformer: CrsTransformer;
  geometry: ColumnSchema | null;
  /** Longitude or easting. */
  x: ColumnSchema | null;
  /** Latitude or northing. */
  y: ColumnSchema | null;
}

function numericWithRole(schema: TableSchema, role: ColumnSchema['role']['value']): ColumnSchema | undefined {
  return schema.columns.find((c) => c.role.value === role && (c.type.value === 'number' || c.type.value === 'integer'));
}

/**
 * Where a view's coordinates are: its geometry column, or else its numeric longitude and latitude
 * columns (easting and northing when the CRS is projected). Null when there is neither.
 */
export function coordinateSource(
  schema: TableSchema,
  geographic: boolean,
): { geometry: ColumnSchema } | { x: ColumnSchema; y: ColumnSchema } | null {
  const g = schema.geometryColumn === null ? undefined : schema.columns.find((c) => c.id === schema.geometryColumn);
  if (g !== undefined && g.type.value === 'geometry') return { geometry: g };
  const x = numericWithRole(schema, geographic ? 'longitude' : 'easting');
  const y = numericWithRole(schema, geographic ? 'latitude' : 'northing');
  return x === undefined || y === undefined ? null : { x, y };
}

export function crsPlanFor(s: CrsStep, schema: TableSchema): CrsPlan {
  const from = schema.crs?.value.code;
  if (from === undefined || from === 'unknown') {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The coordinate reference system of the data is not known, so its coordinates cannot be transformed.`,
      tx`Set the coordinate reference system of the dataset first.`,
    );
  }
  if (from === s.toCrs) {
    throw new EngineError(
      'INVALID_INPUT',
      tx`The coordinates are already in ${from}.`,
      tx`Choose another coordinate reference system.`,
    );
  }
  const transformer = crsTransformer(from, s.toCrs);
  const geographic = transformer.from.kind === 'geographic';
  const src = coordinateSource(schema, geographic);
  if (src === null) {
    // Whole sentences for each pair, so a translation is free to word each its own way.
    throw geographic
      ? new EngineError(
          'INVALID_INPUT',
          tx`The data has no geometry column and no numeric latitude and longitude columns to transform from ${from}.`,
          tx`Set the latitude and longitude roles on the coordinate columns first.`,
        )
      : new EngineError(
          'INVALID_INPUT',
          tx`The data has no geometry column and no numeric easting and northing columns to transform from ${from}.`,
          tx`Set the easting and northing roles on the coordinate columns first.`,
        );
  }
  return 'geometry' in src
    ? { transformer, geometry: src.geometry, x: null, y: null }
    : { transformer, geometry: null, x: src.x, y: src.y };
}

export function validateStep(
  s: StepInput,
  schema: TableSchema,
  st?: Pick<StepState, 'other' | 'conventions'>,
): { ok: true } | { ok: false; error: EngineErrorData } {
  try {
    switch (s.kind) {
      case 'join': {
        const other = st?.other?.(s.datasetId);
        validateJoin(s, schema, other);
        readJoin(s, other as JoinSource);
        break;
      }
      case 'transform_crs':
        crsPlanFor(s, schema);
        break;
      case 'local_time':
        localTimePlanFor(s, schema);
        break;
      case 'gas_properties':
        gasPlanFor(s, schema);
        if (st?.conventions !== undefined) requireConventions(s, st.conventions);
        break;
      case 'lng_energy':
        lngPlanFor(s, schema);
        if (st?.conventions !== undefined) requireConventions(s, st.conventions);
        break;
      case 'boil_off':
        boilOffPlanFor(s, schema);
        break;
      case 'cargo_emissions':
        emissionPlanFor(s, schema);
        break;
      case 'convert_unit': {
        conversionFor(s, schema);
        const id = derivedColumnId(s.columnId, s.toUnit);
        if (schema.columns.some((c) => c.id === id)) {
          throw new EngineError(
            'INVALID_INPUT',
            tx`The column is already converted to ${s.toUnit}.`,
            tx`Remove the earlier conversion first.`,
            {
              column: id,
            },
          );
        }
        break;
      }
      case 'calculate':
        validateCalculation(s, schema);
        break;
      case 'filter':
        compilePredicate(s.predicate, schema);
        break;
      case 'resample':
        validateResample(s, schema);
        break;
      case 'select_columns': {
        if (s.columnIds.length === 0) {
          throw new EngineError(
            'INVALID_INPUT',
            tx`Select at least one column to keep.`,
            tx`Tick the columns to keep.`,
          );
        }
        if (new Set(s.columnIds).size !== s.columnIds.length) {
          throw new EngineError('INVALID_INPUT', tx`A column is selected twice.`, tx`Select each column once.`);
        }
        for (const id of s.columnIds) findColumn(schema, id);
        break;
      }
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: toErrorData(e) };
  }
}

function derivedFor(
  step: ConvertStep & { id: Step['id']; seq: Step['seq'] },
  source: ColumnSchema,
  method: ConversionMethod,
): DerivedColumn {
  const unit = getUnit(method.to);
  const schema: ColumnSchema = {
    ...source,
    id: derivedColumnId(step.columnId, step.toUnit),
    name: step.mode === 'replace' ? source.name : `${source.name} (${method.to})`,
    type: { ...source.type, value: 'number' },
    unit: userDetection<string | null>(method.to, step.seq),
    quantity: unit?.quantity ?? source.quantity,
    derivedFrom: { column: step.columnId, step: step.id },
  };
  return {
    schema,
    reads: [step.columnId],
    compute: (get, r) => {
      const v = get(step.columnId, r);
      return typeof v === 'number' ? applyConversion(method, v) : null;
    },
  };
}

/** The column ID a transformation gives the column it transforms. */
export function transformedColumnId(columnId: ColumnId, toCrs: string): ColumnId {
  return `${columnId}~${toCrs.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The transformed columns of a coordinate transformation, each replacing its source column. */
function crsDerived(step: CrsStep & { id: Step['id']; seq: Step['seq'] }, plan: CrsPlan): DerivedColumn[] {
  const t = plan.transformer;
  const from = { column: '', step: step.id };
  if (plan.geometry !== null) {
    const g = plan.geometry;
    return [
      {
        schema: { ...g, id: transformedColumnId(g.id, step.toCrs), derivedFrom: { ...from, column: g.id } },
        reads: [g.id],
        compute: (get, r) => transformGeometry(get(g.id, r), t),
      },
    ];
  }
  const x = plan.x as ColumnSchema;
  const y = plan.y as ColumnSchema;
  const geographic = t.to.kind === 'geographic';
  const sameKind = t.from.kind === t.to.kind;
  const unit = (c: ColumnSchema) =>
    sameKind
      ? c.unit
      : { ...c.unit, value: geographic ? null : 'm', source: 'user' as const, evidence: `Set by step ${step.id}.` };
  const column = (c: ColumnSchema, axis: 0 | 1): DerivedColumn => {
    const role = geographic ? (axis === 0 ? 'longitude' : 'latitude') : axis === 0 ? 'easting' : 'northing';
    const name = sameKind
      ? c.name
      : geographic
        ? axis === 0
          ? 'Longitude'
          : 'Latitude'
        : axis === 0
          ? 'Easting'
          : 'Northing';
    return {
      schema: {
        ...c,
        id: transformedColumnId(c.id, step.toCrs),
        name,
        type: { ...c.type, value: 'number' },
        role: sameKind ? c.role : { ...c.role, value: role, source: 'user', evidence: `Set by step ${step.id}.` },
        unit: unit(c),
        quantity: sameKind ? c.quantity : geographic ? null : 'length',
        derivedFrom: { ...from, column: c.id },
      },
      reads: [x.id, y.id],
      compute: (get, r) => {
        const vx = get(x.id, r);
        const vy = get(y.id, r);
        if (typeof vx !== 'number' || typeof vy !== 'number') return null;
        const p = t.forward(vx, vy);
        return p === null ? null : p[axis];
      },
    };
  };
  return [column(x, 0), column(y, 1)];
}

type ViewPlaces = NonNullable<ConstructorParameters<typeof View>[1]['places']>;
type CrsCode = NonNullable<TableSchema['crs']>['value']['code'];

interface Built {
  view: View;
  order: ColumnId[];
  derived: DerivedColumn[];
  hidden: ColumnId[];
  places?: ViewPlaces;
}

function buildWorking(ds: Dataset, st: StepState): Built {
  const derived: DerivedColumn[] = [];
  const hidden = new Set<ColumnId>();
  let order = ds.schema.columns.map((c) => c.id);
  let current = new View(ds, {
    overlay: st.overlay,
    excluded: st.excluded,
    derived: [],
    hidden: [],
    rowFilter: null,
    columnOrder: null,
  });
  let places: ViewPlaces | undefined;
  for (const step of st.steps) {
    if (step.kind === 'convert_unit') {
      const source = findColumn(current.schema, step.columnId);
      const method = conversionFor(step, current.schema);
      const d = derivedFor(step, source, method);
      derived.push(d);
      const at = order.indexOf(step.columnId);
      if (step.mode === 'replace') {
        hidden.add(step.columnId);
        order = [...order.slice(0, at), d.schema.id, ...order.slice(at + 1)];
      } else {
        order = [...order.slice(0, at + 1), d.schema.id, ...order.slice(at + 1)];
      }
    } else if (step.kind === 'join') {
      const table = joinTableOf(st, step);
      const keys = step.keys.map((k) => k.left);
      joinedSchemas(step, table, step.id).forEach((schema, i) => {
        derived.push({
          schema,
          reads: keys,
          compute: (get, r) => {
            const key = joinKey(keys.map((c) => get(c, r)));
            return key === null ? null : (table.rows.get(key)?.[i] ?? null);
          },
        });
      });
      // After the last key column, in the order the step lists them.
      const at = Math.max(...keys.map((c) => order.indexOf(c)));
      const ids = step.columns.map((a) => joinedColumnId(keys[0] as ColumnId, a.name.trim()));
      order = [...order.slice(0, at + 1), ...ids, ...order.slice(at + 1)];
    } else if (step.kind === 'calculate') {
      const schema = calculatedSchema(step, current.schema, step.id, step.seq);
      const expression = step.expression;
      const reads = calculationColumns(expression);
      derived.push({ schema, reads, compute: (get, r) => evaluateCalculation(expression, (c) => get(c, r)) });
      // After the last column it reads, in the view's order.
      const at = Math.max(...reads.map((c) => order.indexOf(c)));
      order = [...order.slice(0, at + 1), schema.id, ...order.slice(at + 1)];
    } else if (step.kind === 'gas_properties') {
      const added = gasDerived(step, gasPlanFor(step, current.schema));
      derived.push(...added);
      // After the last component column, in the order the step lists them.
      const at = Math.max(...step.components.map((c) => order.indexOf(c.column)));
      order = [...order.slice(0, at + 1), ...added.map((d) => d.schema.id), ...order.slice(at + 1)];
    } else if (step.kind === 'lng_energy') {
      const plan = lngPlanFor(step, current.schema);
      const added = lngDerived(step, plan);
      derived.push(...added);
      // After the last column it reads, in the order the step lists them.
      const at = Math.max(...plan.reads.map((c) => order.indexOf(c.id)));
      order = [...order.slice(0, at + 1), ...added.map((d) => d.schema.id), ...order.slice(at + 1)];
    } else if (step.kind === 'boil_off') {
      const plan = boilOffPlanFor(step, current.schema);
      const added = boilOffDerived(step, plan, current);
      derived.push(...added);
      // After the last column it reads, in the order the step lists them.
      const at = Math.max(...plan.reads.map((c) => order.indexOf(c.id)));
      order = [...order.slice(0, at + 1), ...added.map((d) => d.schema.id), ...order.slice(at + 1)];
    } else if (step.kind === 'cargo_emissions') {
      const plan = emissionPlanFor(step, current.schema);
      const added = emissionDerived(step, plan);
      derived.push(...added);
      // After the last column it reads, in the order the step lists them.
      const at = Math.max(...plan.reads.map((c) => order.indexOf(c.id)));
      order = [...order.slice(0, at + 1), ...added.map((d) => d.schema.id), ...order.slice(at + 1)];
    } else if (step.kind === 'local_time') {
      // Its column of instants replaces the column of local times, in place.
      const d = localTimeDerived(step, localTimePlanFor(step, current.schema), current);
      derived.push(d);
      hidden.add(step.columnId);
      order = order.map((c) => (c === step.columnId ? d.schema.id : c));
    } else if (step.kind === 'transform_crs') {
      const plan = crsPlanFor(step, current.schema);
      for (const d of crsDerived(step, plan)) {
        derived.push(d);
        const source = d.schema.derivedFrom?.column as ColumnId;
        hidden.add(source);
        order = order.map((c) => (c === source ? d.schema.id : c));
      }
      places = {
        crs: {
          value: { code: plan.transformer.to.code as CrsCode, source: 'user' },
          confidence: 'high',
          assumed: false,
          source: 'user',
          method: 'transform',
          evidence: `Transformed from ${plan.transformer.from.code} by step ${step.id}.`,
        },
        geometryColumn:
          plan.geometry === null ? current.schema.geometryColumn : transformedColumnId(plan.geometry.id, step.toCrs),
      };
    } else continue;
    current = new View(ds, {
      overlay: st.overlay,
      excluded: st.excluded,
      derived: [...derived],
      hidden: [...hidden],
      rowFilter: null,
      columnOrder: order,
      ...(places === undefined ? {} : { places }),
    });
  }
  return { view: current, order, derived, hidden: [...hidden], ...(places === undefined ? {} : { places }) };
}

export function buildWorkingView(ds: Dataset, st: StepState): View {
  return buildWorking(ds, st).view;
}

export function buildOutputView(ds: Dataset, st: StepState): View {
  const working = buildWorking(ds, st);
  const all = new Set(working.view.schema.columns.map((c) => c.id));
  let columns = working.order.filter((c) => all.has(c));
  let rows: RowSet | null = null;
  let schema = working.view.schema;
  let resample: (ResampleStep & { id: Step['id']; seq: Step['seq'] }) | null = null;
  for (const step of st.steps) {
    if (resample !== null) requireNothingAfterResample([resample]);
    if (step.kind === 'resample') {
      resample = step;
    } else if (step.kind === 'filter') {
      const test = compilePredicate(step.predicate, schema);
      const keep = new RowSet(ds.rowCount);
      for (let i = 0; i < working.view.rowCount; i++) {
        const r = working.view.rowIdAt(i);
        if (rows !== null && !rows.has(r)) continue;
        if (test((c) => working.view.value(r, c))) keep.add(r);
      }
      rows = keep;
    } else if (step.kind === 'select_columns') {
      for (const id of step.columnIds) findColumn(schema, id);
      columns = [...step.columnIds];
      schema = { ...schema, columns: columns.map((id) => findColumn(working.view.schema, id)) };
    }
  }
  const unselected = [...all].filter((c) => !columns.includes(c));
  const output = new View(ds, {
    overlay: st.overlay,
    excluded: st.excluded,
    derived: working.derived,
    hidden: [...working.hidden, ...unselected],
    rowFilter: rows,
    columnOrder: columns,
    ...(working.places === undefined ? {} : { places: working.places }),
  });
  return resample === null ? output : resampledView(output, resample, resample.id, resample.seq);
}

/** What the audit log records of a transformation: the systems, the operations and the accuracy. */
export function crsTransformationOf(
  s: CrsStep,
  schema: TableSchema,
): {
  from: string;
  to: string;
  operations: { code: string; name: string; method: string; accuracy: number | null }[];
  accuracy: number;
  registryVersion: string;
  source: string;
} {
  const t = crsPlanFor(s, schema).transformer;
  return {
    from: t.from.code,
    to: t.to.code,
    operations: t.operations.map((o) => ({ ...o })),
    accuracy: t.accuracy,
    registryVersion: CRS_REGISTRY_VERSION,
    source: CRS_REGISTRY_SOURCE,
  };
}

/**
 * A step in plain language, with its template for the interface to translate (UI-09, D-29): the
 * columns' and coordinate systems' names, units and numbers are values as written. A filter's own
 * label is the user's text and reads the same in every language.
 */
export function describeStep(s: StepInput, schema: TableSchema, st?: Pick<StepState, 'joins' | 'other'>): Msg {
  switch (s.kind) {
    case 'join': {
      const kept = 'id' in s ? st?.joins?.get((s as Step).id)?.name : undefined;
      return describeJoin(s, schema, kept ?? st?.other?.(s.datasetId)?.name);
    }
    case 'transform_crs': {
      try {
        const t = crsPlanFor(s, schema).transformer;
        const datum = t.operations.filter((o) => o.accuracy !== null).map((o) => `${o.name} (${o.code})`);
        const [from, to] = [`${t.from.code} (${t.from.name})`, `${t.to.code} (${t.to.name})`];
        return datum.length === 0
          ? tx`Transform coordinates from ${from} to ${to}`
          : tx`Transform coordinates from ${from} to ${to}, through ${datum.join(' and ')}, accurate to ${t.accuracy} m`;
      } catch {
        return tx`Transform coordinates to ${s.toCrs}`;
      }
    }
    case 'convert_unit': {
      const c = schema.columns.find((x) => x.id === s.columnId);
      const name = c?.name ?? s.columnId;
      try {
        const m = conversionFor(s, schema);
        const linear = m.fromOffset === 0 && m.toOffset === 0;
        const how = linear ? `×${m.fromFactor / m.toFactor}` : m.formula;
        return s.mode === 'add_column'
          ? tx`Convert ${name} from ${m.from} to ${m.to} (${how}, ${m.source}), as a new column`
          : tx`Convert ${name} from ${m.from} to ${m.to} (${how}, ${m.source})`;
      } catch {
        return tx`Convert ${name} to ${s.toUnit}`;
      }
    }
    case 'calculate':
      return describeCalculation(s, schema);
    case 'local_time':
      return describeLocalTime(s, schema);
    case 'gas_properties':
      return describeGas(s, schema);
    case 'lng_energy':
      return describeLng(s, schema);
    case 'boil_off':
      return describeBoilOff(s, schema);
    case 'cargo_emissions':
      return describeEmissions(s, schema);
    case 'filter':
      return s.label === undefined ? tx`Keep rows where ${describePredicate(s.predicate, schema)}` : verbatim(s.label);
    case 'select_columns':
      return tx`Keep columns ${s.columnIds.map((id) => schema.columns.find((c) => c.id === id)?.name ?? id).join(', ')}`;
    case 'resample':
      return describeResample(s, schema);
  }
}

/** The step as it would be recorded next, for building the views with it. */
function nextStepOf(st: StepState, s: StepInput): Step {
  return { ...s, id: `s${st.steps.length + 1}`, seq: Number.MAX_SAFE_INTEGER } as Step;
}

/**
 * Refuses a step whose views would not build: a conversion or transformation runs before every
 * filter and selection, so one that replaces a column an earlier filter or selection reads would
 * leave that step without its column.
 */
export function requireNextStepBuilds(ds: Dataset, st: StepState, s: StepInput): void {
  // A resample is last and reads the output so far, and a join, a gas's properties, an LNG energy,
  // a boil-off or a cargo's emissions only add columns, so none breaks an earlier step: what fails is
  // its own.
  if (
    s.kind === 'resample' ||
    s.kind === 'join' ||
    s.kind === 'gas_properties' ||
    s.kind === 'lng_energy' ||
    s.kind === 'boil_off' ||
    s.kind === 'cargo_emissions'
  ) {
    // Times a resample's zone cannot place in a day are refused before its size (D-44).
    if (s.kind === 'resample') requireResampleTimes(buildOutputView(ds, st), s);
    buildOutputView(ds, { ...st, steps: [...st.steps, nextStepOf(st, s)] });
    return;
  }
  const builds = (steps: Step[]) => {
    try {
      buildOutputView(ds, { ...st, steps: [...steps, nextStepOf(st, s)] });
      return true;
    } catch {
      return false;
    }
  };
  if (builds(st.steps)) return;
  const broken = st.steps.find((_, i) => !builds(st.steps.slice(0, i + 1)))?.id ?? 'a later step';
  throw new EngineError(
    'INVALID_INPUT',
    tx`This step would break step ${broken}, which uses a column it replaces.`,
    tx`Remove step ${broken} first, then apply it again after this step.`,
  );
}

/**
 * What a local-time step would make of the times in the working view so far. Throws when the
 * step does not fit that view, or when the zone's clocks skipped a time or a time is outside the
 * years it can read.
 */
export function localTimeOf(ds: Dataset, st: StepState, s: LocalTimeStep): LocalTimeSummary {
  const before = buildWorkingView(ds, st);
  const plan = localTimePlanFor(s, before.schema);
  const reading = readLocalTimesOf(before, s, plan);
  requireReadable(reading, plan);
  return localTimeSummary(reading, plan);
}

/**
 * What a gas-properties step would make of the rows of the working view so far. Throws when the
 * step does not fit that view, or when it would give no row a property.
 */
export function gasOf(ds: Dataset, st: StepState, s: GasStep): GasSummary {
  const before = buildWorkingView(ds, st);
  const gas = gasSummary(before, gasPlanFor(s, before.schema));
  requireCalculated(gas, s);
  return gas;
}

/**
 * What an LNG step would make of the rows of the working view so far. Throws when the step does
 * not fit that view, or when it would give no row an energy delivered.
 */
export function lngOf(ds: Dataset, st: StepState, s: LngStep): LngSummary {
  const before = buildWorkingView(ds, st);
  const lng = lngSummary(before, lngPlanFor(s, before.schema), s);
  requireLngCalculated(lng, s);
  return lng;
}

/**
 * What a boil-off step would make of the rows of the working view so far. Throws when the step
 * does not fit that view, or when it would give no row all its values.
 */
export function boilOffOf(ds: Dataset, st: StepState, s: BoilOffStep): BoilOffSummary {
  const before = buildWorkingView(ds, st);
  const reading = readBoilOff(before, s, boilOffPlanFor(s, before.schema));
  requireBoilOff(reading);
  return reading.summary;
}

/**
 * What a step would make of the emissions of the cargoes in the rows of the working view so far.
 * Throws when the step does not fit that view, or when it would give no cargo all its values.
 */
export function emissionsOf(ds: Dataset, st: StepState, s: EmissionStep): EmissionSummary {
  const before = buildWorkingView(ds, st);
  const emissions = emissionSummary(before, emissionPlanFor(s, before.schema));
  requireEmissionsCalculated(emissions);
  return emissions;
}

/** The first column a step reads that adds several, and the first it adds. */
function firstColumns(s: GasStep | LngStep | BoilOffStep | EmissionStep): [ColumnId, ColumnId] {
  const name = (s.columns[0]?.name ?? '').trim();
  const of = (reads: ColumnId[], idOf: (first: ColumnId, name: string) => ColumnId): [ColumnId, ColumnId] => {
    const first = reads[0] as ColumnId;
    return [first, idOf(first, name)];
  };
  switch (s.kind) {
    case 'gas_properties':
      return of(
        s.components.map((c) => c.column),
        gasColumnId,
      );
    case 'lng_energy':
      return of(lngColumns(s), lngColumnId);
    case 'boil_off':
      return of(boilOffColumns(s), boilOffColumnId);
    case 'cargo_emissions':
      return of(emissionColumns(s), emissionColumnId);
  }
}

export function previewStep(ds: Dataset, st: StepState, s: StepInput, sampleSize = 20): StepPreview {
  try {
    requireNothingAfterResample(st.steps);
  } catch (e) {
    return { ok: false, error: toErrorData(e), description: '', sample: [] };
  }
  const outputBefore = buildOutputView(ds, st);
  const schema = isWorkingStep(s) ? buildWorkingView(ds, st).schema : outputBefore.schema;
  const valid = validateStep(s, schema, st);
  if (!valid.ok) return { ok: false, error: valid.error, description: '', sample: [] };
  try {
    requireNextStepBuilds(ds, st, s);
  } catch (e) {
    return { ok: false, error: toErrorData(e), description: '', sample: [] };
  }
  const described = describeStep(s, schema, st);
  const description = { description: described.text, descriptionText: textOf(described) };
  const next: StepState = { ...st, steps: [...st.steps, nextStepOf(st, s)] };
  const after = buildOutputView(ds, next);
  const sample: StepPreview['sample'] = [];
  if (s.kind === 'convert_unit') {
    const working = buildWorkingView(ds, next);
    const id = derivedColumnId(s.columnId, s.toUnit);
    const before = buildWorkingView(ds, st);
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: before.value(r, s.columnId), after: working.value(r, id) });
    }
    return { ok: true, method: conversionFor(s, schema), ...description, sample, resultingRows: after.rowCount };
  }
  if (s.kind === 'join') {
    // The first key column, and the first column the join adds; and the rows it finds nothing for.
    const table = joinTableOf(st, { ...s, id: '' });
    const working = buildWorkingView(ds, next);
    const before = buildWorkingView(ds, st);
    const key = s.keys[0]?.left as ColumnId;
    const id = joinedColumnId(key, (s.columns[0]?.name ?? '').trim());
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: before.value(r, key), after: working.value(r, id) });
    }
    return {
      ok: true,
      ...description,
      sample,
      resultingRows: after.rowCount,
      unmatched: unmatchedRows(working, s, table),
    };
  }
  if (s.kind === 'calculate') {
    // The first column a calculation reads, and the result.
    const first = calculationColumns(s.expression)[0] as ColumnId;
    const working = buildWorkingView(ds, next);
    const before = buildWorkingView(ds, st);
    const id = calculatedColumnId(first, s.name.trim());
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: before.value(r, first), after: working.value(r, id) });
    }
  }
  if (s.kind === 'local_time') {
    let localTime: LocalTimeSummary;
    try {
      localTime = localTimeOf(ds, st, s);
    } catch (e) {
      return { ok: false, error: toErrorData(e), ...description, sample: [] };
    }
    const working = buildWorkingView(ds, next);
    const before = buildWorkingView(ds, st);
    const id = localTimeColumnId(s.columnId);
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: before.value(r, s.columnId), after: working.value(r, id) });
    }
    return { ok: true, ...description, sample, resultingRows: after.rowCount, localTime };
  }
  if (s.kind === 'gas_properties' || s.kind === 'lng_energy' || s.kind === 'boil_off' || s.kind === 'cargo_emissions') {
    let made: Pick<StepPreview, 'gas' | 'lng' | 'boilOff' | 'emissions'>;
    try {
      if (s.kind === 'gas_properties') made = { gas: gasOf(ds, st, s) };
      else if (s.kind === 'lng_energy') made = { lng: lngOf(ds, st, s) };
      else if (s.kind === 'boil_off') made = { boilOff: boilOffOf(ds, st, s) };
      else made = { emissions: emissionsOf(ds, st, s) };
    } catch (e) {
      return { ok: false, error: toErrorData(e), ...description, sample: [] };
    }
    const working = buildWorkingView(ds, next);
    const [first, id] = firstColumns(s);
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: working.value(r, first), after: working.value(r, id) });
    }
    return { ok: true, ...description, sample, resultingRows: after.rowCount, ...made };
  }
  if (s.kind === 'transform_crs') {
    // The first coordinate a transformation changes: the geometry, or the longitude or easting.
    const plan = crsPlanFor(s, schema);
    const source = (plan.geometry ?? plan.x) as ColumnSchema;
    const working = buildWorkingView(ds, next);
    const before = buildWorkingView(ds, st);
    const id = transformedColumnId(source.id, s.toCrs);
    for (let i = 0; i < Math.min(sampleSize, working.rowCount); i++) {
      const r = working.rowIdAt(i);
      sample.push({ rowId: r, before: before.value(r, source.id), after: working.value(r, id) });
    }
  }
  return { ok: true, ...description, sample, resultingRows: after.rowCount };
}
