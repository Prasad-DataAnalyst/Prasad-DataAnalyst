/**
 * The energy of LNG cargoes (SAD decision D-54): columns of the energy delivered by the cargo in
 * each row and what it is made from, recalculated by the general formula of the GIIGNL handbook
 * from the volume, the density and the calorific value of the LNG, the gas that took its place and
 * the gas the ship burned meanwhile (the gas module), and compared with the stated values. A
 * working step, as a calculation is. Each column it reads has a unit of the quantity it is read
 * for; nothing is assumed of one without. Values are taken to m³, K, kPa, kg/m³, MJ/kg and MJ by
 * the unit registry's factors, and none is rounded on the way. The native engine (lng_step.rs)
 * follows the same rules in the same order, with the same messages.
 */
import {
  LNG_ENERGY_UNITS,
  LNG_OUTPUTS,
  LNG_TRANSFERS,
  LNG_VAPOUR_GASES,
  canonicalNumber,
  chainTexts,
  lngCalculates,
  lngOutputUnit,
  referenceTemperatureText,
  tx,
  typeWord,
  userDetection,
  type AuditSeq,
  type CellValue,
  type ColumnId,
  type ColumnRole,
  type ColumnSchema,
  type ConversionMethod,
  type LngGap,
  type LngGapReason,
  type LngOutput,
  type LngSummary,
  type LogicalType,
  type Msg,
  type QuantityKind,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { GAS_DATA, LNG_COMPONENTS, LNG_DATA, LngCalculator, LngVapourCalculator, type Lng } from '@tw/gas';
import type { DerivedColumn, View } from '@tw/table';
import { allUnits, applyConversion, conversionMethod, getUnit, quantityText } from '@tw/units';
import {
  checkAdded,
  compositionColumns,
  findColumn,
  invalid,
  isObject,
  requireCombustion,
  requireMetering,
  requireTolerance,
  toPercent,
  totalText,
  written,
  type CompositionColumns,
} from './gas';

export type LngStep = Extract<StepInput, { kind: 'lng_energy' }>;
type Quality = LngStep['quality'];
type Composed = Extract<Quality, { components: unknown }>;
type Vapour = NonNullable<LngStep['vapour']>;
type VapourState = Extract<Vapour, { temperature: unknown }>;

/** What a column is read for: how a message names it, its quantity, the unit it is taken to, and one it may be in. */
interface Use {
  what: Msg;
  quantity: QuantityKind;
  unit: string;
  example: string;
}

const use = (what: Msg, quantity: QuantityKind, unit: string, example: string): Use => ({
  what,
  quantity,
  unit,
  example,
});

const USES = {
  transferred: use(tx`the volume transferred`, 'volume', 'm3', 'm3'),
  before: use(tx`the volume before the transfer`, 'volume', 'm3', 'm3'),
  after: use(tx`the volume after the transfer`, 'volume', 'm3', 'm3'),
  temperature: use(tx`the temperature of the LNG`, 'temperature', 'K', 'degC'),
  density: use(tx`the density`, 'density', 'kg/m3', 'kg/m3'),
  grossMass: use(tx`the calorific value`, 'calorific_mass', 'MJ/kg', 'MJ/kg'),
  vapourEnergy: use(tx`the energy of the displaced gas`, 'energy', 'MJ', 'MMBtu'),
  vapourTemperature: use(tx`the temperature of the displaced gas`, 'temperature', 'K', 'degC'),
  vapourPressure: use(tx`the pressure of the displaced gas`, 'pressure_abs', 'kPa', 'mbar'),
  atmosphere: use(tx`the atmospheric pressure`, 'pressure_abs', 'kPa', 'mbar'),
  engineRoom: use(tx`the energy of the gas to the engine room`, 'energy', 'MJ', 'MMBtu'),
  statedDensity: use(tx`the stated density`, 'density', 'kg/m3', 'kg/m3'),
  statedGrossMass: use(tx`the stated calorific value`, 'calorific_mass', 'MJ/kg', 'MJ/kg'),
  statedEnergy: use(tx`the stated energy`, 'energy', 'MJ', 'MMBtu'),
} as const;
type UseName = keyof typeof USES;

/** A column the step reads, and the conversion of its values to the unit they are calculated in. */
interface Source {
  column: ColumnSchema;
  method: ConversionMethod;
}

/** What one row gives: every value that can be calculated from what it has, and why it has no energy delivered. */
export interface LngValues {
  values: Readonly<Record<LngOutput, number | null>>;
  gap: (Omit<LngGap['first'], 'row'> & { reason: LngGapReason }) | null;
  blanks: number;
  /** True when the step reads an energy of gas to the engine room and the row has none. */
  noEngineRoom: boolean;
  /** The stated energy, in the step's unit. */
  stated: number | null;
}

/** What the step needs: the columns it reads and the method. */
export interface LngPlan {
  /** Every column it reads, the first of the volume first. */
  reads: ColumnSchema[];
  /** The names of the columns that state volume fractions. */
  byVolume: string[];
  /** The values of one row, whose cells `get` gives. */
  row(get: (c: ColumnId) => CellValue): LngValues;
}

/** The column ID of an LNG step's column: the first column it reads, and its name. */
export function lngColumnId(first: ColumnId, name: string): ColumnId {
  return `${first}~${`lng_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The columns a step reads, in the order it reads them: those of the volume first. */
export function lngColumns(s: LngStep): ColumnId[] {
  const { volume, quality, vapour, engineRoom, stated } = s;
  return [
    ...('transferred' in volume ? [volume.transferred] : [volume.before, volume.after]),
    ...('components' in quality
      ? [...quality.components.map((c) => c.column), quality.temperature]
      : [quality.density, quality.grossMass]),
    ...(vapour === undefined
      ? []
      : 'energy' in vapour
        ? [vapour.energy]
        : [vapour.temperature, vapour.pressure, ...(vapour.atmosphere === undefined ? [] : [vapour.atmosphere])]),
    ...(engineRoom === undefined ? [] : [engineRoom]),
    ...[stated?.density, stated?.grossMass, stated?.energy].filter((c) => c !== undefined),
  ];
}

/** The step with each of its columns taken to another. */
export function mapLngColumns(s: LngStep, f: (c: ColumnId) => ColumnId): LngStep {
  const { volume, quality, vapour, engineRoom, stated } = s;
  return {
    ...s,
    volume:
      'transferred' in volume
        ? { transferred: f(volume.transferred) }
        : { before: f(volume.before), after: f(volume.after) },
    quality:
      'components' in quality
        ? {
            ...quality,
            components: quality.components.map((c) => ({ component: c.component, column: f(c.column) })),
            temperature: f(quality.temperature),
          }
        : { density: f(quality.density), grossMass: f(quality.grossMass) },
    ...(vapour === undefined
      ? {}
      : {
          vapour:
            'energy' in vapour
              ? { energy: f(vapour.energy) }
              : {
                  ...vapour,
                  temperature: f(vapour.temperature),
                  pressure: f(vapour.pressure),
                  ...(vapour.atmosphere === undefined ? {} : { atmosphere: f(vapour.atmosphere) }),
                },
        }),
    ...(engineRoom === undefined ? {} : { engineRoom: f(engineRoom) }),
    ...(stated === undefined
      ? {}
      : {
          stated: {
            ...(stated.density === undefined ? {} : { density: f(stated.density) }),
            ...(stated.grossMass === undefined ? {} : { grossMass: f(stated.grossMass) }),
            ...(stated.energy === undefined ? {} : { energy: f(stated.energy) }),
          },
        }),
  };
}

/** Whether a setting has text, as a column ID is, in each of `keys`, and nothing in any of `others`. */
const holdsText = (v: unknown, keys: readonly string[], others: readonly string[] = []): boolean =>
  isObject(v) && keys.every((k) => typeof v[k] === 'string') && !others.some((k) => k in v);

const SURVEYED = ['before', 'after'];
const STATED = ['density', 'grossMass'];

/** Checks that the settings have the shape of an LNG step's; a step may come from anywhere. */
function requireSettings(s: LngStep): void {
  if (!LNG_TRANSFERS.includes(s.transfer)) {
    throw invalid(tx`The step does not say whether the LNG was loaded or unloaded.`, tx`Choose loading or unloading.`);
  }
  if (!holdsText(s.volume, ['transferred'], SURVEYED) && !holdsText(s.volume, SURVEYED, ['transferred'])) {
    throw invalid(
      tx`The step does not say which columns hold the volume.`,
      tx`Choose the column of the volume transferred, or those of the volumes before and after the transfer.`,
    );
  }
  const composed = isObject(s.quality) && 'components' in s.quality;
  if (composed ? !holdsText(s.quality, ['temperature'], STATED) : !holdsText(s.quality, STATED, ['temperature'])) {
    throw invalid(
      tx`The step does not say where the density and the calorific value come from.`,
      tx`Give the composition and the temperature of the LNG, or the columns that state both values.`,
    );
  }
  const vapour = s.vapour as unknown;
  if (vapour !== undefined && !holdsText(vapour, ['energy'], ['temperature', 'pressure', 'atmosphere', 'gas'])) {
    const gases = LNG_VAPOUR_GASES as readonly unknown[];
    if (
      !holdsText(vapour, ['temperature', 'pressure'], ['energy']) ||
      !gases.includes((vapour as VapourState).gas) ||
      !['string', 'undefined'].includes(typeof (vapour as VapourState).atmosphere)
    ) {
      throw invalid(
        tx`The step does not say where the energy of the displaced gas comes from.`,
        tx`Choose the column of its energy, or those of its temperature and pressure and what the gas is taken as. Leave it out to deduct none.`,
      );
    }
  }
  if (s.engineRoom !== undefined && typeof (s.engineRoom as unknown) !== 'string') {
    throw invalid(
      tx`The step does not say which column holds the energy of the gas to the engine room.`,
      tx`Choose a column, or leave it out.`,
    );
  }
  const stated = s.stated as unknown;
  const held = [...STATED, 'energy'].filter((k) => isObject(stated) && stated[k] !== undefined);
  if (stated !== undefined && (held.length === 0 || !holdsText(stated, held))) {
    throw invalid(
      tx`The step does not say which columns hold the stated values.`,
      tx`Choose a column of a density, a calorific value or an energy to compare with, or leave them out.`,
    );
  }
  if (!LNG_ENERGY_UNITS.includes(s.energyUnit)) {
    throw invalid(
      tx`The unit of the energies is given as ${written(s.energyUnit)}, which is not one of ${LNG_ENERGY_UNITS.join(', ')}.`,
      tx`Choose one of them.`,
    );
  }
}

/** Reads the columns of a step one after another, each checked against what it is read for. */
class Columns {
  private readonly named = new Map<ColumnId, Msg>();

  constructor(private readonly schema: TableSchema) {}

  read(id: ColumnId, name: UseName): Source {
    const column = this.number(id, USES[name].what);
    return this.inUnitOf(column, USES[name]);
  }

  /** The pressure of the displaced gas: absolute, or gauge with the column of the atmospheric pressure. */
  pressure(id: ColumnId, atmosphere: ColumnId | undefined): { pressure: Source; atmosphere: Source | null } {
    const column = this.number(id, USES.vapourPressure.what);
    const unit = column.unit.value;
    const gauge = unit !== null && getUnit(unit)?.quantity === 'pressure_gauge';
    if (!gauge) {
      const pressure = this.inUnitOf(column, USES.vapourPressure);
      if (atmosphere === undefined) return { pressure, atmosphere: null };
      throw invalid(
        tx`${column.name} is in ${unit ?? ''}, an absolute pressure, so no atmospheric pressure is added to it.`,
        tx`Leave the column of the atmospheric pressure out, or correct the unit of ${column.name} first.`,
      );
    }
    if (atmosphere === undefined) {
      throw invalid(
        tx`${column.name} is in ${unit}, a gauge pressure, and the energy of the displaced gas needs an absolute one.`,
        tx`Choose the column of the atmospheric pressure too, which is then added.`,
      );
    }
    return {
      pressure: { column, method: conversionMethod(unit, 'kPag') },
      atmosphere: this.read(atmosphere, 'atmosphere'),
    };
  }

  /** A column of numbers, which the step reads for one thing only. */
  private number(id: ColumnId, what: Msg): ColumnSchema {
    const c = findColumn(this.schema, id);
    if (c.type.value !== 'number' && c.type.value !== 'integer') {
      throw invalid(
        tx`${c.name} holds ${typeWord(c.type.value)} values, and ${what} is a number.`,
        tx`Choose a number column, or change the column type first.`,
      );
    }
    const other = this.named.get(c.id);
    if (other !== undefined) {
      throw invalid(tx`${c.name} is chosen for ${other} and for ${what}.`, tx`Choose another column for one of them.`);
    }
    this.named.set(c.id, what);
    return c;
  }

  private inUnitOf(column: ColumnSchema, { what, quantity, unit, example }: Use): Source {
    const from = column.unit.value;
    if (from === null) {
      throw invalid(
        tx`${column.name} has no unit, and ${what} needs one.`,
        tx`Set the column unit first, such as ${example}.`,
      );
    }
    if (getUnit(from)?.quantity !== quantity) {
      const units = allUnits().filter((u) => u.quantity === quantity);
      throw invalid(
        tx`${column.name} is in ${from}, which is not a unit of ${quantityText(quantity)}.`,
        tx`Choose a column in ${units.map((u) => u.code).join(', ')}, or correct its unit first.`,
      );
    }
    return { column, method: conversionMethod(from, unit) };
  }
}

/** The composition of a step, whose components the density method must have. */
function requireLngComponents(s: Composed, { sources }: CompositionColumns): void {
  s.components.forEach(({ component }, i) => {
    if (LNG_COMPONENTS.some((c) => c.id === component)) return;
    throw invalid(
      tx`The density method of ${LNG_DATA.standard} has no molar volume for ${component}, which ${sources[i]?.column.name ?? ''} holds.`,
      tx`Leave the column out if it holds none, or take the density and the calorific value from columns that state them.`,
    );
  });
}

const positive = (x: number) => x > 0;
const notNegative = (x: number) => x >= 0;
const any = () => true;
const finite = (x: number | null) => (x !== null && Number.isFinite(x) ? x : null);

/** One row being calculated: its cells, and the first thing that keeps it from having an energy delivered. */
class Reading {
  gap: LngValues['gap'] = null;

  constructor(private readonly get: (c: ColumnId) => CellValue) {}

  raw(c: ColumnSchema): number | null {
    const v = this.get(c.id);
    return typeof v === 'number' ? v : null;
  }

  lacks(gap: NonNullable<LngValues['gap']>): null {
    this.gap ??= gap;
    return null;
  }

  /**
   * The value of a column in the unit it is calculated in, or null when it has none that `holds`
   * allows; one past the largest number in that unit is not a value either.
   */
  value({ column, method }: Source, holds: (x: number) => boolean): number | null {
    const raw = this.raw(column);
    if (raw === null) return this.lacks({ reason: 'missing', column: column.name });
    const x = applyConversion(method, raw);
    if (Number.isFinite(x) && holds(x)) return x;
    return this.lacks({ reason: 'impossible', column: column.name, value: raw });
  }
}

/** What one part of a step gives for a row. */
type Part<T> = (row: Reading) => T;

function volumeOf(s: LngStep, columns: Columns): Part<number | null> {
  if ('transferred' in s.volume) {
    const source = columns.read(s.volume.transferred, 'transferred');
    return (row) => row.value(source, positive);
  }
  const [before, after] = [columns.read(s.volume.before, 'before'), columns.read(s.volume.after, 'after')];
  const loading = s.transfer === 'loading';
  return (row) => {
    const [first, last] = [row.value(before, notNegative), row.value(after, notNegative)];
    if (first === null || last === null) return null;
    const volume = loading ? last - first : first - last;
    return volume > 0 ? volume : row.lacks({ reason: 'direction', value: last - first });
  };
}

interface QualityValues {
  density: number | null;
  grossMass: number | null;
  /** The LNG itself, when it comes from a composition. */
  lng: Lng | null;
  blanks: number;
}

function composedQuality(
  s: LngStep,
  quality: Composed,
  { sources }: CompositionColumns,
  temperature: Source,
): Part<QualityValues> {
  const calculator = new LngCalculator(
    quality.components.map((c) => c.component),
    s.combustionTemperature,
    quality.tolerance,
  );
  return (row) => {
    const shares = sources.map(({ column, unit }) => {
      const v = row.raw(column);
      return v === null ? null : toPercent(v, unit);
    });
    const composition = calculator.row(shares);
    let lng: Lng | null = null;
    let blanks = 0;
    if (composition.kind === 'calculated') ({ lng, blanks } = composition);
    else if (composition.kind === 'empty') {
      row.lacks({ reason: 'missing', column: sources[0]?.column.name ?? '' });
    } else if (composition.kind === 'negative') {
      const c = sources[shares.findIndex((x) => x !== null && x < 0)]?.column as ColumnSchema;
      row.lacks({ reason: 'impossible', column: c.name, value: row.raw(c) as number });
    } else row.lacks({ reason: 'outside', value: Math.min(composition.total, Number.MAX_VALUE) });
    const kelvin = row.value(temperature, positive);
    let density: number | null = null;
    if (lng !== null && kelvin !== null) {
      const outside = lng.outside(kelvin);
      density = outside === null ? lng.density(kelvin) : row.lacks({ reason: 'limits', ...outside });
    }
    return { density, grossMass: lng?.grossMass ?? null, lng, blanks };
  };
}

function qualityOf(s: LngStep, columns: Columns, composition: CompositionColumns | null): Part<QualityValues> {
  const { quality } = s;
  if ('components' in quality) {
    return composedQuality(
      s,
      quality,
      composition as CompositionColumns,
      columns.read(quality.temperature, 'temperature'),
    );
  }
  const [density, grossMass] = [columns.read(quality.density, 'density'), columns.read(quality.grossMass, 'grossMass')];
  return (row) => ({
    density: row.value(density, positive),
    grossMass: row.value(grossMass, positive),
    lng: null,
    blanks: 0,
  });
}

function vapourOf(s: LngStep, columns: Columns): Part<(volume: number | null, lng: Lng | null) => number | null> {
  const { vapour } = s;
  if (vapour === undefined) return () => () => 0;
  if ('energy' in vapour) {
    const energy = columns.read(vapour.energy, 'vapourEnergy');
    return (row) => () => row.value(energy, notNegative);
  }
  const temperature = columns.read(vapour.temperature, 'vapourTemperature');
  const { pressure, atmosphere } = columns.pressure(vapour.pressure, vapour.atmosphere);
  requireMetering(vapour.meteringTemperature);
  const calculator = new LngVapourCalculator(vapour.gas, s.combustionTemperature, vapour.meteringTemperature);
  const methane = vapour.gas === 'methane' ? calculator.calorificValue(null) : null;
  return (row) => (volume, lng) => {
    const kelvin = row.value(temperature, positive);
    let kPa = row.value(pressure, atmosphere === null ? positive : any);
    if (atmosphere !== null) {
      const air = row.value(atmosphere, positive);
      if (kPa !== null && air !== null && !positive(kPa + air)) {
        const c = pressure.column;
        row.lacks({ reason: 'impossible', column: c.name, value: row.raw(c) as number });
        kPa = null;
      } else kPa = kPa === null || air === null ? null : kPa + air;
    }
    const calorific = methane ?? (lng === null ? null : calculator.calorificValue(lng));
    return volume === null || kelvin === null || kPa === null || calorific === null
      ? null
      : calculator.energy(volume, kelvin, kPa, calorific);
  };
}

/** Checks an LNG step against the working view so far (validateStep). */
export function lngPlanFor(s: LngStep, schema: TableSchema): LngPlan {
  requireSettings(s);
  const columns = new Columns(schema);
  const volume = volumeOf(s, columns);
  let composition: CompositionColumns | null = null;
  if ('components' in s.quality) {
    composition = compositionColumns(s.quality, schema);
    requireLngComponents(s.quality, composition);
    requireTolerance(s.quality.tolerance);
  }
  requireCombustion(s.combustionTemperature);
  const quality = qualityOf(s, columns, composition);
  const vapour = vapourOf(s, columns);
  if (composition === null && s.vapour !== undefined && 'gas' in s.vapour && s.vapour.gas === 'equilibrium') {
    throw invalid(
      tx`A gas in equilibrium with the LNG follows from the composition of the LNG, which this step does not read.`,
      tx`Take the gas as methane, or give the composition.`,
    );
  }
  const engineRoom = s.engineRoom === undefined ? null : columns.read(s.engineRoom, 'engineRoom');
  const { stated } = s;
  if (composition === null && (stated?.density !== undefined || stated?.grossMass !== undefined)) {
    throw invalid(
      tx`The step reads the density and the calorific value from columns, so it has none to compare stated ones with.`,
      tx`Leave the stated density and calorific value out.`,
    );
  }
  const statedOf = (id: ColumnId | undefined, name: UseName) => (id === undefined ? null : columns.read(id, name));
  const statedDensity = statedOf(stated?.density, 'statedDensity');
  const statedGrossMass = statedOf(stated?.grossMass, 'statedGrossMass');
  const statedEnergy = statedOf(stated?.energy, 'statedEnergy');
  const reads = lngColumns(s).map((id) => findColumn(schema, id));
  const first = reads[0] as ColumnSchema;
  checkOutputs(s, schema, first.id);

  const toUnit = conversionMethod('MJ', s.energyUnit);
  // A stated energy goes to the step's unit at once, so one stated in that unit stays as it is.
  const statedInUnit =
    statedEnergy === null
      ? null
      : { column: statedEnergy.column, method: conversionMethod(statedEnergy.method.from, s.energyUnit) };
  const inUnit = (megajoules: number | null) => (megajoules === null ? null : applyConversion(toUnit, megajoules));
  const statedValue = (row: Reading, source: Source | null) => {
    const raw = source === null ? null : row.raw(source.column);
    return source === null || raw === null ? null : applyConversion(source.method, raw);
  };
  const row = (get: (c: ColumnId) => CellValue): LngValues => {
    const reading = new Reading(get);
    const v = volume(reading);
    const { density, grossMass, lng, blanks } = quality(reading);
    const displaced = vapour(reading)(v, lng);
    let burned: number | null = 0;
    let noEngineRoom = false;
    if (engineRoom !== null) {
      noEngineRoom = reading.raw(engineRoom.column) === null;
      if (!noEngineRoom) burned = reading.value(engineRoom, notNegative);
    }
    const mass = v === null || density === null ? null : v * density;
    const liquid = mass === null || grossMass === null ? null : mass * grossMass;
    let delivered: number | null = null;
    if (liquid !== null && displaced !== null && burned !== null) {
      const net = liquid - displaced;
      delivered = finite(inUnit(s.transfer === 'loading' ? net + burned : net - burned));
    }
    if (delivered === null) {
      // Past the largest number, when nothing else is wrong.
      reading.lacks({ reason: 'impossible', column: first.name, value: reading.raw(first) ?? 0 });
    }
    const said = finite(statedValue(reading, statedInUnit));
    const difference = said === null || delivered === null ? null : said - delivered;
    const deviation = (of: number | null, from: number | null) =>
      of === null || from === null ? null : ((of - from) / from) * 100;
    return {
      values: {
        volume: finite(v),
        density: finite(density),
        gross_mass: finite(grossMass),
        mass: finite(mass === null ? null : mass / 1000),
        lng_energy: finite(inUnit(liquid)),
        vapour_energy: finite(inUnit(displaced)),
        delivered_energy: delivered,
        density_deviation: finite(deviation(statedValue(reading, statedDensity), density)),
        gross_mass_deviation: finite(deviation(statedValue(reading, statedGrossMass), grossMass)),
        energy_deviation: finite(deviation(said, delivered)),
        energy_difference: finite(difference),
      },
      gap: delivered === null ? reading.gap : null,
      blanks,
      noEngineRoom,
      stated: said,
    };
  };
  return { reads, byVolume: composition?.byVolume ?? [], row };
}

/** Checks the columns a step adds: what they hold, their names and IDs. */
function checkOutputs(s: LngStep, schema: TableSchema, first: ColumnId): void {
  const listed = s.columns as unknown;
  if (!Array.isArray(listed) || !listed.every((c) => holdsText(c, ['output', 'name']))) {
    throw invalid(
      tx`The new columns are not a list of values and names.`,
      tx`Choose the values to calculate, and name the column of each.`,
    );
  }
  if (s.columns.length === 0) {
    throw invalid(tx`The step calculates no value.`, tx`Choose at least one value.`);
  }
  checkAdded(
    s.columns.map(({ output, name }) => ({ holds: output, name })),
    (output) => {
      if (!LNG_OUTPUTS.includes(output)) {
        throw invalid(tx`An LNG step does not calculate ${output}.`, tx`Choose a listed value.`);
      }
      if (!lngCalculates(output, s)) {
        throw invalid(
          tx`With these settings the step does not calculate ${output}: a column holds it already, or one that it needs is not chosen.`,
          tx`Leave it out, or choose the columns it needs.`,
        );
      }
    },
    schema,
    (name) => lngColumnId(first, name),
  );
}

/** The reasons in the order a summary lists them. */
const REASONS: readonly LngGapReason[] = ['missing', 'impossible', 'direction', 'outside', 'limits'];

/** What the step makes of the rows of `view`, as previews, results and the audit log state it. */
export function lngSummary(view: View, plan: LngPlan, s: LngStep): LngSummary {
  const composed = 'components' in s.quality;
  const calculatesGas = s.vapour !== undefined && 'temperature' in s.vapour;
  const gaps = new Map<LngGapReason, LngGap>();
  let [calculated, blanks, noEngineRoom, total] = [0, 0, 0, 0];
  const compared = { rows: 0, stated: 0, calculated: 0 };
  let largest: { row: number; deviation: number } | null = null;
  for (const r of view.rows()) {
    const row = plan.row((c) => view.value(r, c));
    if (row.gap !== null) {
      const { reason, ...first } = row.gap;
      const gap = gaps.get(reason);
      if (gap === undefined) gaps.set(reason, { reason, rows: 1, first: { row: r, ...first } });
      else gap.rows++;
      continue;
    }
    const energy = row.values.delivered_energy as number;
    calculated++;
    total += energy;
    blanks += row.blanks;
    if (row.noEngineRoom) noEngineRoom++;
    if (row.stated === null) continue;
    compared.rows++;
    compared.stated += row.stated;
    compared.calculated += energy;
    const deviation = row.values.energy_deviation;
    if (deviation !== null && (largest === null || Math.abs(deviation) > Math.abs(largest.deviation))) {
      largest = { row: r, deviation };
    }
  }
  return {
    calorific: composed || calculatesGas ? { standard: GAS_DATA.standard, version: GAS_DATA.version } : null,
    density: composed ? { standard: LNG_DATA.standard, version: LNG_DATA.version } : null,
    energyUnit: s.energyUnit,
    rows: view.rowCount,
    calculated,
    total: calculated === 0 ? null : finite(total),
    gaps: REASONS.flatMap((reason) => gaps.get(reason) ?? []),
    blanks,
    noEngineRoom,
    stated:
      s.stated?.energy === undefined
        ? null
        : {
            rows: compared.rows,
            stated: compared.rows === 0 ? null : finite(compared.stated),
            calculated: compared.rows === 0 ? null : finite(compared.calculated),
            largest,
          },
    byVolume: plan.byVolume,
  };
}

/** What a limit of the density method allows, and what the LNG of a row has instead. */
function limitText({ row, limit, value = 0 }: LngGap['first']): Msg {
  const { temperature, methaneAbove, butanesBelow, pentanesBelow, nitrogenBelow, molarMass } = LNG_DATA.limits;
  const [n, has] = [row + 1, totalText(value)];
  switch (limit) {
    case 'methane':
      return tx`the density method takes LNG with more than ${methaneAbove} mol% of methane, and row ${n} has ${has} mol%`;
    case 'butanes':
      return tx`the density method takes LNG with less than ${butanesBelow} mol% of butanes, and row ${n} has ${has} mol%`;
    case 'pentanes':
      return tx`the density method takes LNG with less than ${pentanesBelow} mol% of pentanes and hexane, and row ${n} has ${has} mol%`;
    case 'nitrogen':
      return tx`the density method takes LNG with less than ${nitrogenBelow} mol% of nitrogen and other inert gases, and row ${n} has ${has} mol%`;
    case 'molar_mass':
      return tx`the density method takes LNG with a molar mass from ${molarMass.from} to ${molarMass.to} kg/kmol, and row ${n} has ${has} kg/kmol`;
    default:
      return tx`the density method takes LNG from ${temperature.from} K to below ${temperature.below} K, and row ${n} is at ${has} K`;
  }
}

/** Refuses a step that would give no row an energy: its columns or their units are not what it takes them for. */
export function requireLngCalculated(g: LngSummary, s: LngStep): void {
  if (g.rows === 0 || g.calculated > 0) return;
  // The reason of the most rows; of several as frequent, the first.
  const gap = g.gaps.reduce((a, b) => (b.rows > a.rows ? b : a));
  const { row, column = '', value = 0 } = gap.first;
  const n = row + 1;
  switch (gap.reason) {
    case 'missing':
      throw invalid(
        tx`No row has an energy delivered: row ${n} has no value in ${column}.`,
        tx`Check that each value is read from the column that holds it.`,
      );
    case 'impossible':
      throw invalid(
        tx`No row has an energy delivered: row ${n} has ${canonicalNumber(value)} in ${column}, which cannot be.`,
        tx`Check that each value is read from the column that holds it, and the unit of each column.`,
      );
    case 'direction':
      throw invalid(
        s.transfer === 'loading'
          ? tx`No row has an energy delivered: in row ${n} the volume on board after the loading is not more than before it.`
          : tx`No row has an energy delivered: in row ${n} the volume on board after the unloading is not less than before it.`,
        tx`Check which column holds which volume, and whether the LNG was loaded or unloaded.`,
      );
    case 'outside':
      throw invalid(
        tx`No row has an energy delivered: the components of row ${n} add up to ${totalText(value)} %, not to within ${canonicalNumber('components' in s.quality ? s.quality.tolerance : 0)} mol% of 100 %.`,
        tx`Check that every component has its column, and the unit of each column: fractions add up to 1, percentages to 100.`,
      );
    case 'limits':
      throw invalid(
        tx`No row has an energy delivered: ${limitText(gap.first)}.`,
        tx`Check the columns of the temperature and the composition, and their units.`,
      );
  }
}

/** The columns a step adds, in its order. */
export function lngDerived(step: LngStep & { id: StepId; seq: AuditSeq }, plan: LngPlan): DerivedColumn[] {
  const first = plan.reads[0] as ColumnSchema;
  const reads = plan.reads.map((c) => c.id);
  return step.columns.map(({ output, name }) => {
    const unit = lngOutputUnit(output, step.energyUnit);
    const schema: ColumnSchema = {
      id: lngColumnId(first.id, name.trim()),
      name: name.trim(),
      sourceHeader: [],
      sourceIndex: first.sourceIndex,
      type: userDetection<LogicalType>('number', step.seq),
      role: userDetection<ColumnRole>('measure', step.seq),
      unit: userDetection<string | null>(unit, step.seq),
      quantity: getUnit(unit)?.quantity ?? null,
      nullMarkers: userDetection<string[]>([], step.seq),
      derivedFrom: { column: first.id, step: step.id },
    };
    return { schema, reads, compute: (get, r) => plan.row((c) => get(c, r)).values[output] };
  });
}

/** The step in plain language, with its template for the interface to translate. */
export function describeLng(s: LngStep, schema: TableSchema): Msg {
  const name = (id: ColumnId) => schema.columns.find((c) => c.id === id)?.name ?? id;
  const names = s.columns.map((c) => c.name.trim()).join(', ');
  const { volume, quality, vapour, engineRoom, stated } = s;
  const parts: Msg[] = [
    'transferred' in volume
      ? tx`the volume from ${name(volume.transferred)}`
      : tx`the volume from ${name(volume.before)} and ${name(volume.after)}`,
  ];
  const combustion = referenceTemperatureText(s.combustionTemperature);
  if ('components' in quality) {
    const from = quality.components.map((c) => name(c.column)).join(', ');
    parts.push(
      tx`the density by ${LNG_DATA.standard} at the temperature in ${name(quality.temperature)} and the calorific value by ${GAS_DATA.standard} with combustion at ${combustion}, both from the mole fractions in ${from} where they add up to within ${canonicalNumber(quality.tolerance)} mol% of 100 %`,
    );
  } else {
    parts.push(
      tx`the density from ${name(quality.density)} and the calorific value with combustion at ${combustion} from ${name(quality.grossMass)}`,
    );
  }
  if (vapour === undefined) parts.push(tx`the displaced gas not deducted`);
  else if ('energy' in vapour) parts.push(tx`less the displaced gas in ${name(vapour.energy)}`);
  else {
    const pressure =
      vapour.atmosphere === undefined
        ? tx`${name(vapour.pressure)}`
        : tx`${name(vapour.pressure)} with ${name(vapour.atmosphere)} added`;
    const metering = referenceTemperatureText(vapour.meteringTemperature);
    parts.push(
      vapour.gas === 'methane'
        ? tx`less the displaced gas, taken as methane, at the temperature in ${name(vapour.temperature)} and the pressure in ${pressure}, metered at ${metering}`
        : tx`less the displaced gas, in equilibrium with the LNG, at the temperature in ${name(vapour.temperature)} and the pressure in ${pressure}, metered at ${metering}`,
    );
  }
  if (engineRoom !== undefined) {
    parts.push(
      s.transfer === 'loading'
        ? tx`plus the gas to the engine room in ${name(engineRoom)}`
        : tx`less the gas to the engine room in ${name(engineRoom)}`,
    );
  }
  const compared = [stated?.density, stated?.grossMass, stated?.energy].filter((c) => c !== undefined).map(name);
  if (compared.length > 0) parts.push(tx`compared with ${compared.join(', ')}`);
  const how = chainTexts(parts, '; ');
  return s.transfer === 'loading'
    ? tx`Calculate ${names} for LNG loaded, energies in ${s.energyUnit}: ${how}`
    : tx`Calculate ${names} for LNG unloaded, energies in ${s.energyUnit}: ${how}`;
}
