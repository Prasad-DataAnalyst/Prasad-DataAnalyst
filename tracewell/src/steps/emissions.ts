/**
 * Emissions of LNG cargoes (SAD decision D-57): columns of what the chain and the voyage of the cargo
 * in each row emitted, added up from the sources a step names. What the ship burned becomes CO₂,
 * methane and nitrous oxide by the factors of a regulation (the emissions module). What a stage
 * before the loading emitted is as its source states it: an amount, or a figure for each unit of
 * energy, which is taken to the cargo by the energy that left the stage or that was delivered. A
 * working step, as a calculation is. Nothing is filled in: a cargo that lacks a cell has none of the
 * values that need it, unless the step says that an empty cell means none. The native engine
 * (emissions_step.rs) follows the same rules in the same order, with the same messages.
 */
import { co2Equivalent, emissionTable, gasesOfFuel, marineFuel, potentialSet } from '@tw/emissions';
import type { GasMasses, Potentials } from '@tw/emissions';
import {
  EMISSION_GASES,
  EMISSION_OUTPUTS,
  EMISSION_PLACES,
  EMISSION_STAGES,
  EMISSION_TABLES,
  MARINE_FUELS,
  MAX_EMISSION_NOTE,
  MAX_EMISSION_SOURCES,
  MOST_CO2_PER_FUEL,
  WARMING_POTENTIAL_SETS,
  canonicalNumber,
  chainTexts,
  emissionCalculates,
  emissionGives,
  emissionOutputUnit,
  emissionStage,
  emissionsStateMethane,
  tx,
  userDetection,
  type AuditSeq,
  type CargoFigures,
  type CargoGap,
  type CellValue,
  type ColumnId,
  type ColumnRole,
  type ColumnSchema,
  type ConversionMethod,
  type EmissionAmount,
  type EmissionGap,
  type EmissionGapReason,
  type EmissionGas,
  type EmissionOutput,
  type EmissionPlace,
  type EmissionSource,
  type EmissionSum,
  type EmissionSummary,
  type FuelFactors,
  type LogicalType,
  type Msg,
  type QuantityKind,
  type ShrinkageFactor,
  type StepId,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import type { DerivedColumn, View } from '@tw/table';
import { allUnits, applyConversion, conversionMethod, getUnit, quantityText } from '@tw/units';
import { NumberColumns, holdsText, unitOf, use, type Source } from './columns';
import { checkAdded, findColumn, invalid, isObject, written } from './gas';

export type EmissionStep = Extract<StepInput, { kind: 'cargo_emissions' }>;

/** What a figure is read from: a column, or the one typed for every cargo, in the unit it is calculated in. */
type From = Source | number;

/** One source, with what its amount is read from and what makes gases of it. */
export interface PlannedSource {
  source: EmissionSource;
  from: From;
  /** For a fuel: its factors, with the share that left unburned and the CO₂ factor that the step gives. */
  factors: FuelFactors | null;
}

/** What the step needs: its columns, each with what takes its values to the unit they are calculated in. */
export interface EmissionPlan {
  /** Every column it reads, that of the energy delivered first. */
  reads: ColumnSchema[];
  energy: Source;
  mass: Source | null;
  loaded: Source | null;
  transmission: From | null;
  liquefaction: From | null;
  sources: PlannedSource[];
  /** None when no source needs them, and then no value does. */
  potentials: Potentials;
}

/** The column ID of an emissions step's column: the column of the energy delivered, and its name. */
export function emissionColumnId(energy: ColumnId, name: string): ColumnId {
  return `${energy}~${`emissions_${name}`.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The columns a step reads, in the order it reads them: that of the energy delivered first. */
export function emissionColumns(s: EmissionStep): ColumnId[] {
  const of = (x: ShrinkageFactor | EmissionAmount | undefined) =>
    x !== undefined && 'column' in x ? x.column : undefined;
  return [
    s.delivered.energy,
    s.delivered.mass,
    s.loaded,
    of(s.shrinkage?.transmission),
    of(s.shrinkage?.liquefaction),
    ...s.sources.map((x) => of(x.from)),
  ].filter((c) => c !== undefined);
}

/** The step with each of its columns taken to another. */
export function mapEmissionColumns(s: EmissionStep, f: (c: ColumnId) => ColumnId): EmissionStep {
  const of = <T extends ShrinkageFactor | EmissionAmount>(x: T): T =>
    'column' in x ? { ...x, column: f(x.column) } : x;
  const { delivered, loaded, shrinkage } = s;
  return {
    ...s,
    delivered: {
      energy: f(delivered.energy),
      ...(delivered.mass === undefined ? {} : { mass: f(delivered.mass) }),
    },
    ...(loaded === undefined ? {} : { loaded: f(loaded) }),
    ...(shrinkage === undefined
      ? {}
      : {
          shrinkage: {
            ...(shrinkage.transmission === undefined ? {} : { transmission: of(shrinkage.transmission) }),
            ...(shrinkage.liquefaction === undefined ? {} : { liquefaction: of(shrinkage.liquefaction) }),
          },
        }),
    sources: s.sources.map((x) => ({ ...x, from: of(x.from) })),
  };
}

/** What each column of the cargo is read for, as a message names it. */
const READ_FOR = {
  energy: tx`the energy delivered`,
  mass: tx`the LNG delivered`,
  loaded: tx`the energy loaded`,
} as const;

/** A place, as a message names it. */
const PLACE_TEXT: Readonly<Record<EmissionPlace, Msg>> = {
  production: tx`production and gathering`,
  transmission: tx`transmission`,
  liquefaction: tx`liquefaction, storage and loading`,
  before_loading: tx`everything before the loading`,
  ballast: tx`the ballast voyage`,
  laden: tx`the laden voyage`,
  voyage: tx`both voyages`,
};

/** What was emitted, as a message names it. */
const GAS_TEXT: Readonly<Record<EmissionGas, Msg>> = {
  co2: tx`CO₂`,
  ch4: tx`methane`,
  n2o: tx`nitrous oxide`,
  co2e: tx`CO₂ equivalent`,
  ch4_of_co2e: tx`methane that the CO₂ equivalent already holds`,
};

/** A name of the register of factors as a part of a message: its own template, so a translation has it. */
const named = (name: string): Msg => ({ text: name, template: name, values: [] });

const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isColumn = (x: unknown) => x === undefined || typeof x === 'string';
const ofShip = (place: EmissionPlace) => emissionStage(place) === 'shipping';

/** Refuses what a source says of a fuel: where it burned, the share that left unburned and the CO₂ it gives. */
function requireFuel(x: Record<string, unknown>, place: EmissionPlace, n: number): void {
  const fuel = MARINE_FUELS.find((f) => f === x['fuel']);
  if (fuel === undefined) throw nothingNamed(n);
  const { name, slips } = marineFuel(fuel);
  if (!ofShip(place)) {
    throw invalid(
      tx`Source ${n} is ${named(name)}, which is counted for a voyage and not for ${PLACE_TEXT[place]}.`,
      tx`Give what the stage emitted, or choose a voyage.`,
    );
  }
  if ('per' in x) {
    throw invalid(
      tx`Source ${n} is ${named(name)}, which is given by its mass and not for a unit of energy.`,
      tx`Leave the energy out.`,
    );
  }
  const { slip, co2 } = x;
  if ('slip' in x && !slips) {
    throw invalid(
      tx`Source ${n} gives the share of ${named(name)} that leaves unburned, which is counted only for LNG.`,
      tx`Leave the share out.`,
    );
  }
  if ('slip' in x && !(isNumber(slip) && slip >= 0 && slip <= 100)) {
    throw invalid(
      tx`The share of source ${n} that leaves unburned is given as ${written(slip)}, which is not a number from 0 to 100.`,
      tx`Type it in % of the mass of the fuel.`,
    );
  }
  if ('co2' in x && !(isNumber(co2) && co2 > 0 && co2 <= MOST_CO2_PER_FUEL)) {
    throw invalid(
      tx`The CO₂ of source ${n} is given as ${written(co2)} t for each tonne of fuel, which is not a number above 0 and up to ${MOST_CO2_PER_FUEL}, what pure carbon gives.`,
      tx`Type the tonnes of CO₂ that a tonne of the fuel gives when it burns.`,
    );
  }
}

const nothingNamed = (n: number) =>
  invalid(tx`Source ${n} does not say what was burned or emitted.`, tx`Choose a listed fuel or gas.`);

/** Refuses what a source says of a gas: for which energy it is. */
function requireGas(x: Record<string, unknown>, place: EmissionPlace, n: number): void {
  const gas = EMISSION_GASES.find((g) => g === x['gas']);
  if (gas === undefined) throw nothingNamed(n);
  if ('slip' in x || 'co2' in x) {
    throw invalid(
      tx`Source ${n} is ${GAS_TEXT[gas]} and not a fuel, so it has no share that leaves unburned and no CO₂ factor.`,
      tx`Leave both out.`,
    );
  }
  if (!('per' in x)) return;
  if (x['per'] !== 'leaving' && x['per'] !== 'delivered') {
    throw invalid(
      tx`Source ${n} does not say for which energy it is.`,
      tx`Choose the energy that left the stage or the energy delivered.`,
    );
  }
  if (x['per'] === 'leaving' && ofShip(place)) {
    throw invalid(
      tx`Source ${n} is for the energy that left a stage, and ${PLACE_TEXT[place]} is counted by the energy delivered.`,
      tx`Give the figure for the energy delivered.`,
    );
  }
}

/** Refuses a source of the wrong shape, or one that gives what cannot be. */
function requireSource(x: unknown, n: number): void {
  const place = EMISSION_PLACES.find((p) => isObject(x) && p === x['place']);
  if (!isObject(x) || place === undefined) {
    throw invalid(
      tx`Source ${n} does not say where it was burned or emitted.`,
      tx`Choose a stage of the chain or a voyage.`,
    );
  }
  if ('fuel' in x === 'gas' in x) throw nothingNamed(n);
  if ('fuel' in x) requireFuel(x, place, n);
  else requireGas(x, place, n);
  const from = x['from'];
  const column = holdsText(from, ['column'], ['value', 'unit']);
  if (!column && !(holdsText(from, ['unit'], ['column']) && 'value' in (from as object))) {
    throw invalid(tx`Source ${n} does not say how much it was.`, tx`Choose a column, or type an amount and its unit.`);
  }
  const { value } = from as { value?: unknown };
  if (!column && !(isNumber(value) && value >= 0)) {
    throw invalid(
      tx`Source ${n} is given as ${written(value)}, which is not a number of zero or more.`,
      tx`Type what was burned or emitted. Credits and offsets are not a part of it.`,
    );
  }
  if (x['data'] !== 'primary' && x['data'] !== 'secondary') {
    throw invalid(
      tx`Source ${n} does not say whether its data are primary or secondary.`,
      tx`Choose primary for data of the chain of these cargoes, and secondary for those of an industry, a region or a typical stage.`,
    );
  }
  if ('blank' in x && (x['blank'] !== 'none' || !column)) {
    throw invalid(
      tx`Source ${n} says of an empty cell something other than that it means none, or has no column.`,
      tx`Leave it out, or say that an empty cell of its column means none.`,
    );
  }
  if ('note' in x) {
    const { note } = x;
    if (typeof note !== 'string' || note.trim() === '' || [...note].length > MAX_EMISSION_NOTE) {
      throw invalid(
        tx`The note of source ${n} is not a text of 1 to ${MAX_EMISSION_NOTE} characters.`,
        tx`Shorten it, or leave it out.`,
      );
    }
  }
}

/** Refuses sources that would count something twice, or methane of a figure that is not given. */
function requireNoneTwice(sources: readonly EmissionSource[]): void {
  const before = sources.find((x) => x.place !== 'before_loading' && !ofShip(x.place));
  if (before !== undefined && sources.some((x) => x.place === 'before_loading')) {
    throw invalid(
      tx`The step gives ${PLACE_TEXT.before_loading} as one figure and ${PLACE_TEXT[before.place]} by itself, which would count it twice.`,
      tx`Leave one of the two out.`,
    );
  }
  for (const [i, x] of sources.entries()) {
    if (!('gas' in x) || x.gas !== 'ch4_of_co2e') continue;
    if (sources.some((y) => 'gas' in y && y.gas === 'co2e' && y.place === x.place)) continue;
    throw invalid(
      tx`Source ${i + 1} is methane that a CO₂ equivalent already holds, and the step gives no CO₂ equivalent for ${PLACE_TEXT[x.place]}.`,
      tx`Give the CO₂ equivalent of the same place, or choose methane that is added.`,
    );
  }
}

/** The stages that a figure for the energy leaving a place is carried through, the last one first. */
function stagesAfter(place: EmissionPlace): ('liquefaction' | 'transmission')[] {
  if (place === 'production') return ['liquefaction', 'transmission'];
  return place === 'transmission' ? ['liquefaction'] : [];
}

/** Refuses a shrinkage factor that cannot be, one that a source needs and is not given, and one that none needs. */
function requireShrinkage(s: EmissionStep): void {
  const given = s.shrinkage as unknown;
  if (given !== undefined && !isObject(given)) {
    throw invalid(
      tx`The shrinkage factors are not given stage by stage.`,
      tx`Give those of the transmission and the liquefaction, or leave them out.`,
    );
  }
  const leaving = s.sources.map((x) => 'gas' in x && x.per === 'leaving');
  for (const stage of ['transmission', 'liquefaction'] as const) {
    const factor = (given as Record<string, unknown> | undefined)?.[stage];
    const needs = s.sources.findIndex((x, i) => leaving[i] === true && stagesAfter(x.place).includes(stage));
    if (factor === undefined) {
      if (needs < 0) continue;
      const x = s.sources[needs] as EmissionSource;
      throw invalid(
        tx`Source ${needs + 1} is for the energy that left ${PLACE_TEXT[x.place]}, and the step does not say how much of it ${PLACE_TEXT[stage]} used up.`,
        tx`Give the shrinkage factor of that stage: the energy that goes into it for each unit that leaves it, 1 when it uses none.`,
      );
    }
    if (!holdsText(factor, ['column'], ['value'])) {
      const value = isObject(factor) && !('column' in factor) ? factor['value'] : undefined;
      if (!(isNumber(value) && value >= 1)) {
        throw invalid(
          tx`The shrinkage factor of ${PLACE_TEXT[stage]} is given as ${written(value)}, which is not a number of 1 or more.`,
          tx`Type the energy that goes into the stage for each unit that leaves it, such as 1.08, or choose its column.`,
        );
      }
    }
    if (needs < 0) {
      throw invalid(
        tx`The step gives the shrinkage factor of ${PLACE_TEXT[stage]}, and no source is for the energy that left a stage before it.`,
        tx`Leave the factor out.`,
      );
    }
  }
  const first = leaving.indexOf(true);
  if (first >= 0 && s.loaded === undefined) {
    throw invalid(
      tx`Source ${first + 1} is for the energy that left ${PLACE_TEXT[(s.sources[first] as EmissionSource).place]}, and the step does not say how much energy was loaded.`,
      tx`Choose the column of the energy loaded, or give the figure for the energy delivered.`,
    );
  }
}

/** Refuses a table of factors or warming potentials that are not listed, needed and not given, or given and not needed. */
function requireFactors(s: EmissionStep): void {
  const fuel = s.sources.some((x) => 'fuel' in x);
  if (fuel && !EMISSION_TABLES.some((t) => t === s.factors)) {
    throw invalid(
      tx`The step names a fuel, and no listed table of emission factors.`,
      tx`Choose the table whose factors the statement is to follow.`,
    );
  }
  if (!fuel && 'factors' in s) {
    throw invalid(
      tx`The step names a table of emission factors, and no fuel that it would be used for.`,
      tx`Leave the table out.`,
    );
  }
  const potentials = s.potentials as unknown;
  const warms = fuel || s.sources.some((x) => 'gas' in x && (x.gas === 'ch4' || x.gas === 'n2o'));
  if (!warms) {
    if (!('potentials' in s)) return;
    throw invalid(
      tx`The step gives warming potentials, and no fuel, methane or nitrous oxide that they would be used for.`,
      tx`Leave them out.`,
    );
  }
  const listed = isObject(potentials) && !('ch4' in potentials || 'n2o' in potentials) ? potentials['set'] : undefined;
  if (WARMING_POTENTIAL_SETS.some((w) => w === listed)) return;
  const typed = isObject(potentials) && !('set' in potentials) ? potentials : undefined;
  if (typed === undefined) {
    throw invalid(
      tx`The step does not say how much methane and nitrous oxide warm compared with CO₂.`,
      tx`Choose a listed set of warming potentials, or type both.`,
    );
  }
  for (const gas of ['ch4', 'n2o'] as const) {
    const value = typed[gas];
    if (isNumber(value) && value > 0) continue;
    throw invalid(
      tx`The warming potential of ${GAS_TEXT[gas]} is given as ${written(value)}, which is not a number above zero.`,
      tx`Type how many tonnes of CO₂ warm as much as a tonne of the gas does.`,
    );
  }
}

/** Checks that the settings have the shape of an emissions step's; a step may come from anywhere. */
function requireSettings(s: EmissionStep): void {
  const delivered = s.delivered as unknown;
  if (!holdsText(delivered, ['energy'])) {
    throw invalid(
      tx`The step does not say which column holds ${READ_FOR.energy}.`,
      tx`Choose the column of the energy delivered by gross calorific value.`,
    );
  }
  for (const [id, what] of [
    [(delivered as { mass?: unknown }).mass, READ_FOR.mass],
    [s.loaded, READ_FOR.loaded],
  ] as const) {
    if (isColumn(id)) continue;
    throw invalid(tx`The step does not say which column holds ${what}.`, tx`Choose a column, or leave it out.`);
  }
  const sources = s.sources as unknown;
  if (!Array.isArray(sources) || sources.length === 0) {
    throw invalid(
      tx`The step names nothing that was burned or emitted.`,
      tx`Give at least one source: a fuel the ship burned, or what a stage emitted.`,
    );
  }
  if (sources.length > MAX_EMISSION_SOURCES) {
    throw invalid(
      tx`The step names ${sources.length} sources, more than ${MAX_EMISSION_SOURCES}.`,
      tx`Add some of them up first, such as in a calculated column.`,
    );
  }
  sources.forEach((x, i) => requireSource(x, i + 1));
  requireNoneTwice(s.sources);
  requireShrinkage(s);
  requireFactors(s);
}

/** The unit each quantity of an amount is calculated in. */
const CALCULATED_IN = {
  mass: 't',
  mass_co2e: 'tCO2e',
  mass_per_energy: 'kg/MMBtu',
  co2e_per_energy: 'kgCO2e/MMBtu',
} as const;
type AmountQuantity = keyof typeof CALCULATED_IN;

/** The quantities a source may be in: first those of an amount for each cargo, then those for each unit of energy. */
function quantitiesOf(x: EmissionSource): [AmountQuantity[], AmountQuantity[]] {
  if ('fuel' in x) return [['mass'], []];
  return x.gas === 'co2e'
    ? [
        ['mass_co2e', 'mass'],
        ['co2e_per_energy', 'mass_per_energy'],
      ]
    : [['mass'], ['mass_per_energy']];
}

/** What takes an amount from its unit to the one it is calculated in, which the source must go with. */
function amountMethod(x: EmissionSource, n: number, unit: string): ConversionMethod {
  const [amounts, forEnergy] = quantitiesOf(x);
  const quantity = getUnit(unit)?.quantity;
  const isOf = (qs: readonly AmountQuantity[]) => qs.find((q) => q === quantity);
  const per = 'gas' in x && x.per !== undefined;
  const found = isOf(per ? forEnergy : amounts);
  if (found !== undefined) return conversionMethod(unit, CALCULATED_IN[found]);
  if (per && isOf(amounts) !== undefined) {
    throw invalid(
      tx`Source ${n} is in ${unit}, an amount for each cargo, and says for which energy it is.`,
      tx`Leave the energy out, or give a figure for each unit of energy.`,
    );
  }
  if (isOf(forEnergy) !== undefined) {
    throw invalid(
      tx`Source ${n} is in ${unit}, for each unit of energy, and does not say for which energy.`,
      tx`Say whether it is for the energy that left the stage or for the energy delivered.`,
    );
  }
  const quantities = [...amounts, ...forEnergy];
  const units = quantities.flatMap((q) => allUnits().filter((u) => u.quantity === q));
  throw invalid(
    tx`Source ${n} is in ${unit}, which is not a unit of ${chainTexts(quantities.map(quantityText), ' or ')}.`,
    tx`Give it in ${units.map((u) => u.code).join(', ')}, or correct its unit first.`,
  );
}

/** The columns of an emissions step, each checked against what it is read for. */
class Columns extends NumberColumns {
  read(id: ColumnId, what: Msg, quantity: QuantityKind, unit: string): Source {
    return this.source(id, use(what, quantity, unit, unit));
  }

  /** A shrinkage factor: a ratio, which most tables give without a unit. */
  ratio(id: ColumnId, what: Msg): Source {
    const column = this.number(id, what);
    const unit = column.unit.value ?? 'fraction';
    if (getUnit(unit)?.quantity !== 'fraction') {
      throw invalid(
        tx`${column.name} is in ${unit}, and ${what} is a ratio without a unit.`,
        tx`Choose a column without a unit, or correct its unit first.`,
      );
    }
    return { column, method: conversionMethod(unit, 'fraction') };
  }

  amount(x: EmissionSource, n: number): From {
    const { from } = x;
    if ('value' in from) {
      if (getUnit(from.unit) === undefined) {
        throw invalid(tx`There is no unit ${from.unit} in the unit registry.`, tx`Choose a listed unit.`);
      }
      return applyConversion(amountMethod(x, n, from.unit), from.value);
    }
    const what = tx`the amount of source ${n}`;
    const column = this.number(from.column, what);
    return { column, method: amountMethod(x, n, unitOf(column, what, 't')) };
  }
}

/** Checks an emissions step against the working view so far (validateStep). */
export function emissionPlanFor(s: EmissionStep, schema: TableSchema): EmissionPlan {
  requireSettings(s);
  const columns = new Columns(schema);
  const energy = columns.read(s.delivered.energy, READ_FOR.energy, 'energy', 'MMBtu');
  const mass = s.delivered.mass === undefined ? null : columns.read(s.delivered.mass, READ_FOR.mass, 'mass', 't');
  const loaded = s.loaded === undefined ? null : columns.read(s.loaded, READ_FOR.loaded, 'energy', 'MMBtu');
  const factor = (stage: 'transmission' | 'liquefaction'): From | null => {
    const x = s.shrinkage?.[stage];
    if (x === undefined) return null;
    return 'value' in x ? x.value : columns.ratio(x.column, tx`the shrinkage factor of ${PLACE_TEXT[stage]}`);
  };
  const [transmission, liquefaction] = [factor('transmission'), factor('liquefaction')];
  const factors = s.factors === undefined ? null : emissionTable(s.factors).factors;
  const sources = s.sources.map((source, i): PlannedSource => {
    const from = columns.amount(source, i + 1);
    if (!('fuel' in source) || factors === null) return { source, from, factors: null };
    const { slip, co2 } = source;
    return {
      source,
      from,
      factors: {
        ...factors[source.fuel],
        ...(slip === undefined ? {} : { slip }),
        ...(co2 === undefined ? {} : { co2 }),
      },
    };
  });
  const { potentials: p } = s;
  const { ch4, n2o } = p === undefined ? { ch4: 0, n2o: 0 } : 'set' in p ? potentialSet(p.set) : p;
  checkOutputs(s, schema, energy.column.id);
  const reads = emissionColumns(s).map((id) => findColumn(schema, id));
  return { reads, energy, mass, loaded, transmission, liquefaction, sources, potentials: { ch4, n2o } };
}

/** Checks the columns a step adds: what they hold, their names and IDs. */
function checkOutputs(s: EmissionStep, schema: TableSchema, energy: ColumnId): void {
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
      if (!EMISSION_OUTPUTS.includes(output)) {
        throw invalid(tx`An emissions step does not calculate ${output}.`, tx`Choose a listed value.`);
      }
      if (!emissionCalculates(output, s)) {
        throw invalid(
          tx`With these settings the step does not calculate ${output}: no source gives it, or one leaves open how much of its CO₂ equivalent is methane.`,
          tx`Leave it out, or give the sources it needs.`,
        );
      }
    },
    schema,
    (name) => emissionColumnId(energy, name),
  );
}

/** An amount in the unit it is calculated in, or what keeps it from being known. */
export type CargoAmount = number | CargoGap;

/** What one source emitted for a cargo, in tonnes. */
export interface Emitted extends GasMasses {
  /** What it adds to the total, in tonnes of CO₂ equivalent. */
  co2e: number;
  /** Its amount, in tonnes, or in kg for each MMBtu of `energy`. */
  amount: number;
  /** For a figure for each unit of energy: that energy, in MMBtu. */
  energy: number | null;
  /** Whether its cell is empty and read as none. */
  blank: boolean;
}

/** What is known of the cargo in a row: its energies, and what each source emitted. */
export interface Cargo {
  energy: CargoAmount;
  mass: CargoAmount | null;
  loaded: CargoAmount | null;
  /** The shrinkage factors of the two stages that have one. */
  transmission: CargoAmount | null;
  liquefaction: CargoAmount | null;
  /** In the order of the step's sources. */
  emitted: (Emitted | CargoGap)[];
  /** The first thing that keeps it from having all its values. */
  gap: CargoGap | null;
  /** The empty cells read as none. */
  blanks: number;
}

const isGap = (x: unknown): x is CargoGap => typeof x === 'object' && x !== null && 'reason' in x;
const positive = (x: number) => x > 0;
const notNegative = (x: number) => x >= 0;
/** A value a cargo can have: a finite number, and never minus zero. */
const finite = (x: number): number | null => (Number.isFinite(x) ? x + 0 : null);

/** The cells of a row, read one after another: the first that is not usable is the cargo's gap. */
class Cells {
  gap: CargoGap | null = null;
  blanks = 0;

  constructor(private readonly get: (c: ColumnId) => CellValue) {}

  /** A figure where `holds` allows its value; an empty cell is none when `blank` says so. */
  read(from: From, holds: (x: number) => boolean, blank = false): CargoAmount {
    if (typeof from === 'number') return from;
    const { column, method } = from;
    const raw = this.get(column.id);
    if (typeof raw !== 'number') {
      if (!blank) return this.lacks({ reason: 'missing', column: column.name });
      this.blanks++;
      return 0;
    }
    const x = applyConversion(method, raw);
    return Number.isFinite(x) && holds(x) ? x : this.lacks({ reason: 'impossible', column: column.name, value: raw });
  }

  private lacks(gap: CargoGap): CargoGap {
    this.gap ??= gap;
    return gap;
  }
}

/** Whether what a cargo that lacks nothing emitted, and that for its energy and its mass, are below the largest number. */
function countable(cargo: Cargo): boolean {
  const sum = (of: EmissionSum) => cargo.emitted.reduce((total, x) => total + (x as Emitted)[of], 0);
  const [energy, mass] = [cargo.energy as number, (cargo.mass ?? 1) as number];
  const ch4 = sum('ch4');
  return [(sum('co2e') * 1000) / energy, (ch4 * 1000) / energy, (ch4 * 100) / mass, sum('n2o')].every(Number.isFinite);
}

/** What `get` gives for the cargo in a row, in the order the step reads it. */
export function readCargo(plan: EmissionPlan, get: (c: ColumnId) => CellValue): Cargo {
  const cells = new Cells(get);
  const energy = cells.read(plan.energy, positive);
  const mass = plan.mass === null ? null : cells.read(plan.mass, positive);
  const loaded = plan.loaded === null ? null : cells.read(plan.loaded, positive);
  const atLeastOne = (x: number) => x >= 1;
  const used = {
    transmission: plan.transmission === null ? null : cells.read(plan.transmission, atLeastOne),
    liquefaction: plan.liquefaction === null ? null : cells.read(plan.liquefaction, atLeastOne),
  };
  /** The energy that left a stage for this cargo: what was loaded, and what the stages after it used up. */
  const leaving = (place: EmissionPlace): CargoAmount => {
    let left = loaded ?? 0;
    for (const stage of stagesAfter(place)) {
      const factor = used[stage] ?? 1;
      if (isGap(left)) return left;
      if (isGap(factor)) return factor;
      left *= factor;
    }
    return left;
  };
  const { potentials } = plan;
  const emitted = plan.sources.map(({ source, from, factors }): Emitted | CargoGap => {
    const before = cells.blanks;
    const amount = cells.read(from, notNegative, source.blank === 'none');
    if (isGap(amount)) return amount;
    const blank = cells.blanks > before;
    if (factors !== null) {
      const gases = gasesOfFuel(amount, factors);
      return { ...gases, co2e: co2Equivalent(gases, potentials), amount, energy: null, blank };
    }
    const { gas, per } = source as Extract<EmissionSource, { gas: unknown }>;
    const of = per === undefined ? null : per === 'leaving' ? leaving(source.place) : energy;
    if (isGap(of)) return of;
    const tonnes = of === null ? amount : (amount * of) / 1000;
    const gases: GasMasses = { co2: 0, ch4: 0, n2o: 0 };
    if (gas === 'ch4_of_co2e') gases.ch4 = tonnes;
    else if (gas !== 'co2e') gases[gas] = tonnes;
    const co2e = gas === 'co2e' ? tonnes : gas === 'ch4_of_co2e' ? 0 : co2Equivalent(gases, potentials);
    return { ...gases, co2e, amount, energy: of, blank };
  });
  const cargo: Cargo = { energy, mass, loaded, ...used, emitted, gap: cells.gap, blanks: cells.blanks };
  if (cargo.gap === null && !countable(cargo)) {
    const { id, name } = plan.energy.column;
    cargo.gap = { reason: 'impossible', column: name, value: get(id) as number };
  }
  return cargo;
}

/**
 * What some of the sources of a cargo add up to, in tonnes; null when one that is a part of the sum is
 * not known. Methane that is missing leaves the CO₂ known.
 */
export function emittedBy(
  plan: EmissionPlan,
  cargo: Cargo,
  of: EmissionSum,
  which: (x: EmissionSource) => boolean,
): number | null {
  let sum = 0;
  for (const [i, x] of cargo.emitted.entries()) {
    const { source } = plan.sources[i] as PlannedSource;
    if (!which(source) || !emissionGives(source, of)) continue;
    if (isGap(x)) return null;
    sum += x[of];
  }
  return finite(sum);
}

/** Tonnes as kg for each MMBtu that a cargo delivered. */
const perDelivered = (cargo: Cargo, tonnes: number | null): number | null =>
  tonnes === null || isGap(cargo.energy) ? null : finite((tonnes * 1000) / cargo.energy);

/**
 * A part of a sum of parts that are never negative, in %; null when the sum is none. Divided before it
 * is multiplied, it is never above 100, and 100 when the part is the whole.
 */
const shareOf = (part: number, total: number): number | null => (total === 0 ? null : finite((part / total) * 100));

/** How much of some of the sources of a cargo rests on secondary data, in %; null when they emitted nothing. */
function secondaryShare(plan: EmissionPlan, cargo: Cargo, which: (x: EmissionSource) => boolean): number | null {
  const total = emittedBy(plan, cargo, 'co2e', which);
  const secondary = emittedBy(plan, cargo, 'co2e', (x) => which(x) && x.data === 'secondary');
  return total === null || secondary === null ? null : shareOf(secondary, total);
}

/** A value of a cargo; null when something it needs is not known. */
export function cargoValue(plan: EmissionPlan, cargo: Cargo, output: EmissionOutput): number | null {
  const all = () => true;
  const ship = (x: EmissionSource) => ofShip(x.place);
  const before = (x: EmissionSource) => !ofShip(x.place);
  const sum = (of: EmissionSum, which: (x: EmissionSource) => boolean) => emittedBy(plan, cargo, of, which);
  const perEnergy = (tonnes: number | null) => perDelivered(cargo, tonnes);
  switch (output) {
    case 'total_co2e':
      return sum('co2e', all);
    case 'total_intensity':
      return perEnergy(sum('co2e', all));
    case 'before_loading_co2e':
      return sum('co2e', before);
    case 'before_loading_intensity':
      return perEnergy(sum('co2e', before));
    case 'shipping_co2e':
      return sum('co2e', ship);
    case 'shipping_intensity':
      return perEnergy(sum('co2e', ship));
    case 'production_co2e':
      return sum('co2e', (x) => x.place === 'production');
    case 'transmission_co2e':
      return sum('co2e', (x) => x.place === 'transmission');
    case 'liquefaction_co2e':
      return sum('co2e', (x) => x.place === 'liquefaction');
    case 'ballast_co2e':
      return sum('co2e', (x) => x.place === 'ballast');
    case 'laden_co2e':
      return sum('co2e', (x) => x.place === 'laden');
    case 'shipping_co2':
      return sum('co2', ship);
    case 'shipping_ch4':
      return sum('ch4', ship);
    case 'shipping_n2o':
      return sum('n2o', ship);
    case 'total_ch4':
      return sum('ch4', all);
    case 'ch4_intensity':
      return perEnergy(sum('ch4', all));
    case 'ch4_share': {
      const tonnes = sum('ch4', all);
      return tonnes === null || cargo.mass === null || isGap(cargo.mass) ? null : finite((tonnes * 100) / cargo.mass);
    }
    case 'secondary_share':
      return secondaryShare(plan, cargo, all);
  }
}

/** A cargo that delivered more than was loaded by more than doubles round is one that gained. */
const ENERGY_ROUNDING = 1e-9;
const gainedEnergy = ({ energy, loaded }: Cargo): boolean =>
  !isGap(energy) && loaded !== null && !isGap(loaded) && energy > loaded * (1 + ENERGY_ROUNDING);

/** Everything a statement says of what was emitted for a cargo that has all its values. */
export function cargoFigures(plan: EmissionPlan, cargo: Cargo): CargoFigures {
  const known = (x: CargoAmount | null): number | null => (isGap(x) ? null : x);
  const sources = plan.sources.map((x) => x.source);
  const methane = (which: (x: EmissionSource) => boolean) =>
    emissionsStateMethane(sources.filter(which)) ? emittedBy(plan, cargo, 'ch4', which) : null;
  const all = () => true;
  const ch4 = methane(all);
  const mass = known(cargo.mass);
  return {
    energy: cargo.energy as number,
    mass,
    loaded: known(cargo.loaded),
    gained: gainedEnergy(cargo),
    shrinkage: { transmission: known(cargo.transmission), liquefaction: known(cargo.liquefaction) },
    co2e: emittedBy(plan, cargo, 'co2e', all) as number,
    intensity: cargoValue(plan, cargo, 'total_intensity') as number,
    ch4,
    ch4Intensity: perDelivered(cargo, ch4),
    ch4Share: ch4 === null || mass === null ? null : finite((ch4 * 100) / mass),
    secondary: secondaryShare(plan, cargo, all),
    stages: EMISSION_STAGES.filter((stage) => sources.some((x) => emissionStage(x.place) === stage)).map((stage) => {
      const which = (x: EmissionSource) => emissionStage(x.place) === stage;
      const co2e = emittedBy(plan, cargo, 'co2e', which) as number;
      return {
        stage,
        co2e,
        intensity: perDelivered(cargo, co2e) as number,
        ch4: methane(which),
        secondary: secondaryShare(plan, cargo, which),
      };
    }),
    sources: cargo.emitted.map((x, i) => {
      const source = sources[i] as EmissionSource;
      const { amount, energy, blank, ...gases } = x as Emitted;
      const given = (of: EmissionSum) => (emissionGives(source, of) ? gases[of] : null);
      return { amount, energy, co2: given('co2'), ch4: given('ch4'), n2o: given('n2o'), co2e: given('co2e'), blank };
    }),
  };
}

/** What the step makes of the rows of `view`, as previews, results and the audit log state it. */
export function emissionSummary(view: View, plan: EmissionPlan): EmissionSummary {
  const gaps = new Map<EmissionGapReason, EmissionGap>();
  const total = { co2e: 0, energy: 0, secondary: 0 };
  let [calculated, blanks] = [0, 0];
  let gained: EmissionSummary['gained'] = null;
  let lowest: EmissionSummary['lowest'] = null;
  let highest: EmissionSummary['highest'] = null;
  for (const r of view.rows()) {
    const cargo = readCargo(plan, (c) => view.value(r, c));
    const { energy, loaded, gap } = cargo;
    blanks += cargo.blanks;
    if (gainedEnergy(cargo)) {
      if (gained === null)
        gained = { rows: 1, first: { row: r, loaded: loaded as number, delivered: energy as number } };
      else gained.rows++;
    }
    if (gap !== null) {
      const { reason, ...first } = gap;
      const found = gaps.get(reason);
      if (found === undefined) gaps.set(reason, { reason, rows: 1, first: { row: r, ...first } });
      else found.rows++;
      continue;
    }
    const intensity = cargoValue(plan, cargo, 'total_intensity') as number;
    calculated++;
    total.co2e += emittedBy(plan, cargo, 'co2e', () => true) as number;
    total.energy += energy as number;
    total.secondary += emittedBy(plan, cargo, 'co2e', (x) => x.data === 'secondary') as number;
    if (lowest === null || intensity < lowest.intensity) lowest = { row: r, intensity };
    if (highest === null || intensity > highest.intensity) highest = { row: r, intensity };
  }
  return {
    rows: view.rowCount,
    calculated,
    gaps: REASONS.flatMap((reason) => gaps.get(reason) ?? []),
    total:
      calculated === 0
        ? null
        : {
            co2e: finite(total.co2e),
            energy: finite(total.energy),
            intensity: finite((total.co2e * 1000) / total.energy),
            secondary: shareOf(total.secondary, total.co2e),
          },
    lowest,
    highest,
    blanks,
    gained,
  };
}

/** The reasons in the order a summary lists them. */
const REASONS: readonly EmissionGapReason[] = ['missing', 'impossible'];

/** Refuses a step that would give no cargo a total: its columns or their units are not what it takes them for. */
export function requireEmissionsCalculated(e: EmissionSummary): void {
  if (e.rows === 0 || e.calculated > 0) return;
  // The reason of the most rows; of several as frequent, the first.
  const { reason, first } = e.gaps.reduce((a, b) => (b.rows > a.rows ? b : a));
  const { row, column, value = 0 } = first;
  if (reason === 'missing') {
    throw invalid(
      tx`No cargo has all the values the step needs: row ${row + 1} has no value in ${column}.`,
      tx`Check that each value is read from the column that holds it, or say that an empty cell means none.`,
    );
  }
  throw invalid(
    tx`No cargo has all the values the step needs: row ${row + 1} has ${canonicalNumber(value)} in ${column}, which cannot be.`,
    tx`Check that each value is read from the column that holds it, and the unit of each column.`,
  );
}

/** The columns a step adds, in its order. */
export function emissionDerived(
  step: EmissionStep & { id: StepId; seq: AuditSeq },
  plan: EmissionPlan,
): DerivedColumn[] {
  const first = plan.energy.column;
  const reads = plan.reads.map((c) => c.id);
  return step.columns.map(({ output, name }) => {
    const unit = emissionOutputUnit(output);
    const schema: ColumnSchema = {
      id: emissionColumnId(first.id, name.trim()),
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
    return {
      schema,
      reads,
      compute: (get, r) =>
        cargoValue(
          plan,
          readCargo(plan, (c) => get(c, r)),
          output,
        ),
    };
  });
}

/** A source in plain language. */
function sourceText(x: EmissionSource, name: (id: ColumnId) => string): Msg {
  const what = 'fuel' in x ? named(marineFuel(x.fuel).name) : GAS_TEXT[x.gas];
  const { from } = x;
  let of =
    'column' in from ? tx`${what} in ${name(from.column)}` : tx`${what} of ${canonicalNumber(from.value)} ${from.unit}`;
  if ('fuel' in x) {
    if (x.slip !== undefined) of = tx`${of}, ${canonicalNumber(x.slip)} % of it unburned`;
    if (x.co2 !== undefined) of = tx`${of}, ${canonicalNumber(x.co2)} t of CO₂ for each tonne that burned`;
  } else if (x.per !== undefined) {
    of = x.per === 'leaving' ? tx`${of} for the energy that left it` : tx`${of} for the energy delivered`;
  }
  if (x.blank === 'none') of = tx`${of}, an empty cell as none`;
  if (x.data === 'secondary') of = tx`${of}, secondary data`;
  return tx`${PLACE_TEXT[x.place]}: ${of}`;
}

/** The step in plain language, with its template for the interface to translate. */
export function describeEmissions(s: EmissionStep, schema: TableSchema): Msg {
  const name = (id: ColumnId) => schema.columns.find((c) => c.id === id)?.name ?? id;
  const names = s.columns.map((c) => c.name.trim()).join(', ');
  const parts = s.sources.map((x) => sourceText(x, name));
  for (const stage of ['transmission', 'liquefaction'] as const) {
    const x = s.shrinkage?.[stage];
    if (x === undefined) continue;
    parts.push(
      'value' in x
        ? tx`a shrinkage factor of ${canonicalNumber(x.value)} for ${PLACE_TEXT[stage]}`
        : tx`the shrinkage factor of ${PLACE_TEXT[stage]} from ${name(x.column)}`,
    );
  }
  if (s.loaded !== undefined) parts.push(tx`the energy loaded from ${name(s.loaded)}`);
  if (s.factors !== undefined) parts.push(tx`the emission factors of ${named(emissionTable(s.factors).name)}`);
  const { potentials: p } = s;
  if (p !== undefined) {
    parts.push(
      'set' in p
        ? tx`the warming potentials of the ${named(potentialSet(p.set).name)}`
        : tx`warming potentials of ${canonicalNumber(p.ch4)} for methane and ${canonicalNumber(p.n2o)} for nitrous oxide`,
    );
  }
  return tx`Calculate ${names} for the cargo in each row, by the energy delivered in ${name(s.delivered.energy)}: ${chainTexts(parts, '; ')}`;
}
