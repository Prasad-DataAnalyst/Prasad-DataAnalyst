/**
 * The form of the dialog for the emissions of LNG cargoes (SAD decision D-57), turned into the step it
 * records. Pure, so the dialog and the tests share its rules: the columns that can hold each figure,
 * what the headers propose, what the choices leave to ask and to calculate, and what is still to
 * choose. A header is read for a proposal only. What only the one who states the emissions can know
 * is asked: the kind of engine, whether methane is added or already counted, for which energy a
 * figure is, whether data are primary, and the factors and warming potentials to go by.
 */
import {
  EMISSION_GASES,
  EMISSION_OUTPUTS,
  EMISSION_PLACES,
  MARINE_FUELS,
  emissionCalculates,
  emissionStage,
  type ColumnId,
  type ColumnSchema,
  type EmissionAmount,
  type EmissionData,
  type EmissionGap,
  type EmissionGas,
  type EmissionOutput,
  type EmissionPlace,
  type EmissionSettings,
  type EmissionSource,
  type EmissionSummary,
  type EmissionTableId,
  type MarineFuel,
  type QuantityKind,
  type ShrinkageFactor,
  type StepInput,
  type TableSchema,
  type UnitInfo,
  type WarmingPotentialSet,
  type WarmingPotentials,
} from '@tw/model';
import { msg, t } from '@tw/ui-shell';
import type { FormResult } from './gas-form';
import { typedNumber } from './typed-number';

type EmissionStep = Extract<StepInput, { kind: 'cargo_emissions' }>;

/** What the step reads of the cargo itself. */
export type CargoUse = 'energy' | 'loaded' | 'mass';
/** The stages through which a figure of an earlier one is carried. */
export type ShrinkageStage = 'transmission' | 'liquefaction';
export type EmissionEnergy = 'leaving' | 'delivered';

/** What a field of columns holds for an amount that is typed in the form. No column has this ID. */
export const TYPED = 'typed';

/** One source as chosen and typed; '' is what is still to choose. */
export interface SourceForm {
  place: EmissionPlace | '';
  what: MarineFuel | EmissionGas | '';
  /** The column of its amount, or TYPED for one that holds for every cargo, with its number and unit. */
  amount: ColumnId;
  typed: string;
  unit: string;
  /** For a figure for each unit of energy: which energy. */
  per: EmissionEnergy | '';
  data: EmissionData | '';
  /** As measured on the ship, in place of the table's: % that left unburned, and t of CO₂ from a t. */
  slip: string;
  co2: string;
  /** Whether an empty cell means that there was none. */
  blank: boolean;
  note: string;
}

/** The figure of a stage's shrinkage factor: its column, or TYPED with the number. */
export interface ShrinkageForm {
  amount: ColumnId;
  typed: string;
}

export interface EmissionForm {
  columns: Readonly<Partial<Record<CargoUse, ColumnId>>>;
  sources: readonly SourceForm[];
  shrinkage: Readonly<Record<ShrinkageStage, ShrinkageForm>>;
  factors: EmissionTableId | '';
  potentials: WarmingPotentialSet | typeof TYPED | '';
  /** Warming potentials as typed. */
  typed: Readonly<Record<'ch4' | 'n2o', string>>;
  outputs: readonly EmissionOutput[];
  /** The names typed for the new columns; one without has the name emissionColumnName gives. */
  names: Readonly<Partial<Record<EmissionOutput, string>>>;
}

export const CARGO_LABELS: Readonly<Record<CargoUse, string>> = {
  energy: msg('Energy delivered'),
  loaded: msg('Energy loaded'),
  mass: msg('LNG delivered'),
};

/** The places' names, in English; translated where they are shown. */
export const PLACE_LABELS: Readonly<Record<EmissionPlace, string>> = {
  production: msg('Production and gathering'),
  transmission: msg('Transmission'),
  liquefaction: msg('Liquefaction, storage and loading'),
  before_loading: msg('Everything before the loading'),
  ballast: msg('Ballast voyage'),
  laden: msg('Laden voyage'),
  voyage: msg('Both voyages'),
};

/** A fuel's name, translated, as it begins a choice or a cell. */
export const begun = (name: string): string => name.charAt(0).toLocaleUpperCase() + name.slice(1);

export const GAS_LABELS: Readonly<Record<EmissionGas, string>> = {
  co2: msg('CO₂'),
  ch4: msg('Methane, which is added'),
  n2o: msg('Nitrous oxide'),
  co2e: msg('CO₂ equivalent'),
  ch4_of_co2e: msg('Methane that the CO₂ equivalent holds'),
};

/** The calculated values' names, in English; translated where they are shown. */
export const EMISSION_OUTPUT_LABELS: Readonly<Record<EmissionOutput, string>> = {
  total_co2e: msg('All emissions'),
  total_intensity: msg('All emissions per MMBtu delivered'),
  before_loading_co2e: msg('Emissions before the loading'),
  before_loading_intensity: msg('Emissions before the loading per MMBtu delivered'),
  shipping_co2e: msg('Emissions of the ship'),
  shipping_intensity: msg('Emissions of the ship per MMBtu delivered'),
  production_co2e: msg('Emissions of production and gathering'),
  transmission_co2e: msg('Emissions of transmission'),
  liquefaction_co2e: msg('Emissions of liquefaction, storage and loading'),
  ballast_co2e: msg('Emissions of the ballast voyage'),
  laden_co2e: msg('Emissions of the laden voyage'),
  shipping_co2: msg('CO₂ of the ship'),
  shipping_ch4: msg('Methane of the ship'),
  shipping_n2o: msg('Nitrous oxide of the ship'),
  total_ch4: msg('All methane'),
  ch4_intensity: msg('All methane per MMBtu delivered'),
  ch4_share: msg('All methane as a share of the LNG delivered'),
  secondary_share: msg('Share of the emissions on secondary data'),
};

/** What the form calculates at first, as far as its choices allow; a statement works everything out again. */
const FIRST_OUTPUTS: readonly EmissionOutput[] = [
  ...(['total_co2e', 'total_intensity', 'before_loading_intensity', 'shipping_intensity'] as const),
  ...(['total_ch4', 'ch4_intensity', 'secondary_share'] as const),
];

/** The names the new columns start with. They go into the data, so they are in English in every language. */
const COLUMN_NAMES: Readonly<Record<EmissionOutput, string>> = {
  total_co2e: 'Emissions',
  total_intensity: 'Emissions per MMBtu',
  before_loading_co2e: 'Emissions before loading',
  before_loading_intensity: 'Emissions before loading per MMBtu',
  shipping_co2e: 'Ship emissions',
  shipping_intensity: 'Ship emissions per MMBtu',
  production_co2e: 'Production emissions',
  transmission_co2e: 'Transmission emissions',
  liquefaction_co2e: 'Liquefaction emissions',
  ballast_co2e: 'Ballast voyage emissions',
  laden_co2e: 'Laden voyage emissions',
  shipping_co2: 'Ship CO2',
  shipping_ch4: 'Ship methane',
  shipping_n2o: 'Ship N2O',
  total_ch4: 'Methane',
  ch4_intensity: 'Methane per MMBtu',
  ch4_share: 'Methane share of LNG delivered',
  secondary_share: 'Share on secondary data',
};

/** The name a value's column starts with; beside a column of that name it says it is calculated. */
export function emissionColumnName(output: EmissionOutput, schema: TableSchema): string {
  const name = COLUMN_NAMES[output];
  if (!schema.columns.some((c) => c.name === name)) return name;
  return `Calculated ${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

/** The name of a value's column: as typed, or the one it starts with. */
export function emissionNameOf(f: EmissionForm, output: EmissionOutput, schema: TableSchema): string {
  return f.names[output] ?? emissionColumnName(output, schema);
}

export const isFuel = (what: string): what is MarineFuel => (MARINE_FUELS as readonly string[]).includes(what);
const ofShip = (place: EmissionPlace) => emissionStage(place) === 'shipping';

/** What can be chosen as burned or emitted at a place: a fuel only for a voyage. */
export function whatAt(place: EmissionPlace | ''): { fuels: readonly MarineFuel[]; gases: readonly EmissionGas[] } {
  return { fuels: place === '' || ofShip(place) ? MARINE_FUELS : [], gases: EMISSION_GASES };
}

/** The quantities of an amount for each cargo, and of a figure for each unit of energy. */
const AMOUNTS: readonly QuantityKind[] = ['mass', 'mass_co2e'];
const FOR_ENERGY: readonly QuantityKind[] = ['mass_per_energy', 'co2e_per_energy'];

/** The quantities the amount of something can be in. */
function quantitiesOf(what: SourceForm['what']): readonly QuantityKind[] {
  if (isFuel(what)) return ['mass'];
  return what === '' || what === 'co2e' ? [...AMOUNTS, ...FOR_ENERGY] : ['mass', 'mass_per_energy'];
}

const isNumber = (c: ColumnSchema) => c.type.value === 'number' || c.type.value === 'integer';

/** The columns that can hold the amount of something: numbers in a unit of one of its quantities. */
export function amountColumns(what: SourceForm['what'], schema: TableSchema): ColumnSchema[] {
  const quantities = quantitiesOf(what);
  return schema.columns.filter(
    (c) => isNumber(c) && c.unit.value !== null && c.quantity !== null && quantities.includes(c.quantity),
  );
}

/** The units an amount can be typed in: of CO₂ equivalent those that say so. */
export function amountUnits(what: SourceForm['what'], units: readonly UnitInfo[]): UnitInfo[] {
  const quantities = quantitiesOf(what).filter((q) => what !== 'co2e' || q === 'mass_co2e' || q === 'co2e_per_energy');
  return quantities.flatMap((q) => units.filter((u) => u.quantity === q));
}

/** The columns that can hold what is read of the cargo. */
export function cargoColumns(use: CargoUse, schema: TableSchema): ColumnSchema[] {
  const quantity: QuantityKind = use === 'mass' ? 'mass' : 'energy';
  return schema.columns.filter((c) => isNumber(c) && c.unit.value !== null && c.quantity === quantity);
}

/** The columns that can hold a shrinkage factor: numbers without a unit, or in one of a share. */
export function shrinkageColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter((c) => isNumber(c) && (c.unit.value === null || c.quantity === 'fraction'));
}

/** A source without the choices that its others do not go with, such as a fuel for a stage before the loading. */
export function settled(x: SourceForm, schema: TableSchema, units: readonly UnitInfo[]): SourceForm {
  const { fuels, gases } = whatAt(x.place);
  const what = x.what !== '' && [...fuels, ...gases].includes(x.what) ? x.what : '';
  const column = x.amount === TYPED || amountColumns(what, schema).some((c) => c.id === x.amount);
  const unit = amountUnits(what, units).some((u) => u.code === x.unit);
  return { ...x, what, amount: column ? x.amount : '', unit: unit ? x.unit : '' };
}

/** Whether a settled source is given for each unit of energy. */
export function isForEnergy(x: SourceForm, schema: TableSchema, units: readonly UnitInfo[]): boolean {
  const quantity =
    x.amount === TYPED
      ? units.find((u) => u.code === x.unit)?.quantity
      : schema.columns.find((c) => c.id === x.amount)?.quantity;
  return quantity != null && FOR_ENERGY.includes(quantity);
}

/** Whether the form asks for which energy a settled source is: what a ship emits is for the energy delivered. */
export function asksEnergy(x: SourceForm, schema: TableSchema, units: readonly UnitInfo[]): boolean {
  return (x.place === '' || !ofShip(x.place)) && isForEnergy(x, schema, units);
}

/** What the sources leave to choose below them. */
export interface EmissionNeeds {
  /** The energy loaded, and the shrinkage factor of each stage: for figures of the energy that left one. */
  loaded: boolean;
  transmission: boolean;
  liquefaction: boolean;
  /** A table of factors, for a fuel; and warming potentials, for a fuel, methane or nitrous oxide. */
  factors: boolean;
  potentials: boolean;
}

export function emissionNeeds(f: EmissionForm, schema: TableSchema, units: readonly UnitInfo[]): EmissionNeeds {
  const sources = f.sources.map((x) => settled(x, schema, units));
  const leaving = sources.filter((x) => x.per === 'leaving' && asksEnergy(x, schema, units)).map((x) => x.place);
  const factors = sources.some((x) => isFuel(x.what));
  return {
    loaded: leaving.length > 0,
    transmission: leaving.includes('production'),
    liquefaction: leaving.includes('production') || leaving.includes('transmission'),
    factors,
    potentials: factors || sources.some((x) => x.what === 'ch4' || x.what === 'n2o'),
  };
}

/** A column's name and its header in lower case, its words apart and the digits of CO₂ as they are typed. */
const namesOf = (c: ColumnSchema): string[] =>
  [c.name, c.sourceHeader.join(' ')].map((n) =>
    n
      .toLowerCase()
      .replace(/_/g, ' ')
      .replace(/[₀-₉]/g, (d) => String(d.charCodeAt(0) - 0x2080)),
  );
/** Whether a column's name or its header in the file says something; both are read in lower case. */
export const says = (c: ColumnSchema, word: RegExp): boolean => namesOf(c).some((n) => word.test(n));

/** What a header says of a column of something that was burned or emitted, and not of the cargo itself. */
const EMITTED =
  /emi(t|ss)|vent|flar|slip|fugitive|leak|burn|boil.?off|\bbog\b|consum|\bused\b|fuel|bunker|pilot|\b(h|l|hs|ls|vls|uls)?fo\b|\bm[dg]o\b|diesel|gas.?oil|engine|generator|genset|\bgcu\b|\bco2|\bch4\b|\bn2o\b|methane|nitrous|\bghg\b|greenhouse/;
/** A cargo's LNG, which its ship burns on the voyage that a header names. */
const AS_GAS = /\blng\b|\bgas\b(?!.?oil)|\bbog\b|boil.?off/;
/** What is no source of its own: what stayed on board, and figures that hold others. */
const NO_SOURCE = /water|heel|retain|on board|\brob\b|\btotals?\b|\bsum\b|\ball\b|overall|stated/;

const DELIVERED = /deliver|unload|disch|landed|receiv/;
const LOADED = /(^|[^n])load|lifted|shipped|\bfob\b/;

/** Where a header says that something was emitted; the surest words first. */
const PLACES: readonly [EmissionPlace, RegExp][] = [
  ['before_loading', /(before|up to|until|prior to).{0,12}load|\bfob\b|well.to.(tank|load|port|ship)/],
  ['ballast', /ballast/],
  ['laden', /laden|loaded (voyage|leg|passage|trip)/],
  ['liquefaction', /liquef|\blng (plant|production|train)/],
  ['production', /upstream|production|gathering|wellhead|\bwells?\b|\bfields?\b|processing/],
  ['transmission', /pipeline|transmission/],
  ['liquefaction', /\bplant\b|\btrains?\b|loading/],
  ['voyage', /voyage|shipping|round.?trip/],
];

/** Where a column's figures are of, by its names; '' where they leave it open. */
const placeOf = (c: ColumnSchema): EmissionPlace | '' => PLACES.find(([, word]) => says(c, word))?.[0] ?? '';

/** The engines that the usual short names of LNG carriers stand for, and a boiler. */
const ENGINES: readonly [MarineFuel, RegExp][] = [
  ['lng_boiler', /boiler|steam|turbine|\bgcu\b/],
  ['lng_otto_slow', /\bx-?df\b|\bme-?ga\b/],
  ['lng_diesel_slow', /\bme-?gi\b/],
  ['lng_otto_medium', /\b[dt]fde\b/],
];

/** What a column's figures are of, by its unit and its names; '' where they leave it open. */
function whatOf(c: ColumnSchema): SourceForm['what'] {
  if (c.quantity === 'mass_co2e' || c.quantity === 'co2e_per_energy') return 'co2e';
  if (says(c, /co2.?e(q|\b)|\bghg\b|greenhouse/)) return 'co2e';
  if (says(c, /\bn2o\b|nitrous/)) return 'n2o';
  if (says(c, /\bch4\b|methane/)) return 'ch4';
  if (says(c, /\bco2\b|carbon dioxide/)) return 'co2';
  if (says(c, AS_GAS)) return ENGINES.find(([, word]) => says(c, word))?.[0] ?? '';
  if (says(c, /\bhs?fo\b|heavy fuel/)) return 'hfo';
  if (says(c, /\blfo\b|light fuel/)) return 'lfo';
  return says(c, /\b(ls)?m[dg]o\b|diesel|gas.?oil/) ? 'mdo' : '';
}

export const NEW_SOURCE: SourceForm = {
  ...{ place: '', what: '', amount: '', typed: '', unit: '', per: '', data: '' },
  ...{ slip: '', co2: '', blank: false, note: '' },
};

/** The columns proposed for what is read of the cargo itself. */
export function proposedCargo(schema: TableSchema): EmissionForm['columns'] {
  const energies = cargoColumns('energy', schema).filter((c) => !says(c, EMITTED));
  const delivered = energies.find((c) => says(c, DELIVERED));
  const loaded = energies.find((c) => c !== delivered && says(c, LOADED));
  const energy = delivered ?? energies.find((c) => c !== loaded && placeOf(c) === '');
  const masses = cargoColumns('mass', schema).filter((c) => !says(c, EMITTED));
  const mass = masses.find((c) => says(c, DELIVERED)) ?? masses.find((c) => says(c, /^(lng|cargo)( \(.*)?$/));
  return {
    ...(energy === undefined ? {} : { energy: energy.id }),
    ...(loaded === undefined ? {} : { loaded: loaded.id }),
    ...(mass === undefined ? {} : { mass: mass.id }),
  };
}

/** The sources that the headers name, in the order of the chain. */
export function proposedSources(schema: TableSchema): SourceForm[] {
  const taken = new Set(Object.values(proposedCargo(schema)));
  const found = amountColumns('', schema)
    .filter((c) => !taken.has(c.id) && !says(c, NO_SOURCE))
    .map((c) => ({ c, place: placeOf(c), what: whatOf(c) }))
    .filter(({ c, place, what }) => what !== '' || says(c, EMITTED) || (place !== '' && says(c, AS_GAS)));
  // Beside a CO₂ equivalent of the same place, methane is either a part of it or comes on top.
  const held = new Set(found.filter((x) => x.what === 'co2e').map((x) => x.place));
  const order = (place: SourceForm['place']) =>
    place === '' ? EMISSION_PLACES.length : EMISSION_PLACES.indexOf(place);
  return found
    .sort((a, b) => order(a.place) - order(b.place))
    .map(({ c, place, what }) => ({
      ...NEW_SOURCE,
      place,
      what: what === 'ch4' && held.has(place) ? '' : what,
      amount: c.id,
    }));
}

/** The column proposed for a stage's shrinkage factor. */
function proposedShrinkage(schema: TableSchema, stage: ShrinkageStage): ShrinkageForm {
  const named = shrinkageColumns(schema).find((c) => says(c, /shrink|factor|ratio/) && placeOf(c) === stage);
  return { amount: named?.id ?? '', typed: '' };
}

/** Where the form starts. */
export function initialEmissions(schema: TableSchema): EmissionForm {
  const sources = proposedSources(schema);
  return {
    columns: proposedCargo(schema),
    sources: sources.length > 0 ? sources : [NEW_SOURCE],
    shrinkage: {
      transmission: proposedShrinkage(schema, 'transmission'),
      liquefaction: proposedShrinkage(schema, 'liquefaction'),
    },
    factors: '',
    potentials: '',
    typed: { ch4: '', n2o: '' },
    outputs: FIRST_OUTPUTS,
    names: {},
  };
}

/** Whether the data of every source are primary, or secondary; '' when they differ or one does not say. */
export function commonData(sources: readonly SourceForm[]): SourceForm['data'] {
  const data = sources[0]?.data ?? '';
  return sources.every((x) => x.data === data) ? data : '';
}

const amountOf = (x: SourceForm): EmissionAmount =>
  x.amount === TYPED ? { value: typedNumber(x.typed), unit: x.unit } : { column: x.amount };

/** A source as the step has it, with '' in place of what is still to choose. */
function sourceOf(x: SourceForm, schema: TableSchema, units: readonly UnitInfo[]): EmissionSource {
  const parts = {
    from: amountOf(x),
    data: x.data as EmissionData,
    ...(x.blank && x.amount !== TYPED ? { blank: 'none' as const } : {}),
    ...(x.note.trim() === '' ? {} : { note: x.note.trim() }),
  };
  const place = x.place as EmissionPlace;
  if (isFuel(x.what)) {
    return {
      place: place as 'ballast' | 'laden' | 'voyage',
      fuel: x.what,
      ...(x.slip.trim() === '' || !slips(x.what) ? {} : { slip: typedNumber(x.slip) }),
      ...(x.co2.trim() === '' ? {} : { co2: typedNumber(x.co2) }),
      ...parts,
    };
  }
  const per = asksEnergy(x, schema, units) ? (x.per as EmissionEnergy) : 'delivered';
  return {
    place,
    gas: x.what as EmissionGas,
    ...(isForEnergy(x, schema, units) ? { per } : {}),
    ...parts,
  };
}

/** Whether a share of a fuel leaves unburned, which the ship may have measured: of LNG it does. */
export const slips = (fuel: MarineFuel): boolean => fuel.startsWith('lng_');

/** The settings the form stands for, with '' in place of a column still to choose. */
function settingsOf(f: EmissionForm, schema: TableSchema, units: readonly UnitInfo[]): EmissionSettings {
  const needs = emissionNeeds(f, schema, units);
  const { energy = '', loaded, mass } = f.columns;
  const factor = ({ amount, typed }: ShrinkageForm): ShrinkageFactor =>
    amount === TYPED ? { value: typedNumber(typed) } : { column: amount };
  const { transmission, liquefaction } = f.shrinkage;
  const potentials = (): WarmingPotentials =>
    f.potentials === TYPED
      ? { ch4: typedNumber(f.typed.ch4), n2o: typedNumber(f.typed.n2o) }
      : { set: f.potentials as WarmingPotentialSet };
  return {
    delivered: { energy, ...(mass === undefined ? {} : { mass }) },
    ...(loaded === undefined ? {} : { loaded }),
    sources: f.sources.map((x) => sourceOf(settled(x, schema, units), schema, units)),
    ...(needs.liquefaction
      ? {
          shrinkage: {
            ...(needs.transmission ? { transmission: factor(transmission) } : {}),
            liquefaction: factor(liquefaction),
          },
        }
      : {}),
    ...(needs.factors ? { factors: f.factors as EmissionTableId } : {}),
    ...(needs.potentials ? { potentials: potentials() } : {}),
  };
}

/** The values that the form's choices leave to calculate, in the order the form lists them. */
export function calculable(f: EmissionForm, schema: TableSchema, units: readonly UnitInfo[]): EmissionOutput[] {
  const settings = settingsOf(f, schema, units);
  return EMISSION_OUTPUTS.filter((o) => emissionCalculates(o, settings));
}

/** What a source still lacks, in the order of its fields; null when nothing. */
function sourceLacks(x: SourceForm, n: number, schema: TableSchema, units: readonly UnitInfo[]): string | null {
  if (x.place === '') return t('Choose where source {n} was burned or emitted.', { n });
  if (x.what === '') return t('Choose what was burned or emitted as source {n}.', { n });
  if (x.amount === '') return t('Choose the column of source {n}, or type its amount.', { n });
  if (x.amount === TYPED && x.typed.trim() === '') return t('Type the amount of source {n}.', { n });
  if (x.amount === TYPED && x.unit === '') return t('Choose the unit of source {n}.', { n });
  if (asksEnergy(x, schema, units) && x.per === '') return t('Choose for which energy source {n} is.', { n });
  return x.data === '' ? t('Choose whether the data of source {n} are primary or secondary.', { n }) : null;
}

/** The first thing still to choose, in the order of the form; null when nothing is. */
function emissionLacks(f: EmissionForm, schema: TableSchema, units: readonly UnitInfo[]): string | null {
  if (f.columns.energy === undefined) return t('Choose the column of the energy delivered.');
  if (f.sources.length === 0) return t('Add a source: a fuel that the ship burned, or what a stage emitted.');
  for (const [i, x] of f.sources.entries()) {
    const lacks = sourceLacks(settled(x, schema, units), i + 1, schema, units);
    if (lacks !== null) return lacks;
  }
  const needs = emissionNeeds(f, schema, units);
  if (needs.loaded && f.columns.loaded === undefined) {
    return t('Choose the column of the energy loaded, which a figure for the energy that left a stage needs.');
  }
  for (const stage of ['transmission', 'liquefaction'] as const) {
    const { amount, typed } = f.shrinkage[stage];
    if (!needs[stage] || (amount !== '' && (amount !== TYPED || typed.trim() !== ''))) continue;
    return stage === 'transmission'
      ? t('Give the shrinkage factor of the transmission: its column, or a number.')
      : t('Give the shrinkage factor of the liquefaction: its column, or a number.');
  }
  if (needs.factors && f.factors === '')
    return t('Choose the table of emission factors that the statement is to follow.');
  if (!needs.potentials) return null;
  if (f.potentials === '') return t('Choose how much methane and nitrous oxide warm compared with CO₂.');
  const typed = f.typed.ch4.trim() !== '' && f.typed.n2o.trim() !== '';
  return f.potentials === TYPED && !typed ? t('Type both warming potentials.') : null;
}

/** The step the form records, or what to choose first; the engine has the last word on the rest. */
export function emissionStep(f: EmissionForm, schema: TableSchema, units: readonly UnitInfo[]): FormResult {
  const message = emissionLacks(f, schema, units);
  if (message !== null) return { ok: false, message };
  const outputs = calculable(f, schema, units).filter((o) => f.outputs.includes(o));
  if (outputs.length === 0) return { ok: false, message: t('Choose at least one value.') };
  const step: EmissionStep = {
    kind: 'cargo_emissions',
    ...settingsOf(f, schema, units),
    columns: outputs.map((output) => ({ output, name: emissionNameOf(f, output, schema) })),
  };
  return { ok: true, step };
}

/** A calculated amount as a note writes it: to seven digits, and never less than to the unit. */
const amount = (x: number): number => (Math.abs(x) < 1e7 ? Number(x.toPrecision(7)) : Math.round(x));
/** A figure for each MMBtu, and a share, to the digits that mean something. */
const figure = (x: number): number => Number(x.toPrecision(4));

/** Why cargoes lack a value, with the first of them, and what may help where its cell is a source's. */
function gapNote({ reason, rows: count, first }: EmissionGap, f: EmissionForm, schema: TableSchema): string {
  const of = { count, row: first.row + 1, column: first.column };
  if (reason === 'impossible') {
    return t(
      '{count, plural, one {# cargo lacks} other {# cargoes lack}} a value because a cell holds one that cannot be: the first is {value} in row {row}, {column}.',
      { ...of, value: first.value ?? 0 },
    );
  }
  const column = schema.columns.find((c) => c.name === first.column)?.id;
  const source = f.sources.findIndex((x) => x.amount === column && !x.blank) + 1;
  const why = t(
    '{count, plural, one {# cargo lacks} other {# cargoes lack}} a value because a cell is empty or cannot be read: the first is in row {row}, {column}.',
    of,
  );
  return source === 0
    ? why
    : `${why} ${t('If an empty cell there means that there was none, say so at source {n}.', { n: source })}`;
}

/** What the cargoes with every value come to, and the lowest and the highest of them. */
function totalNotes(s: EmissionSummary): string[] {
  const notes: string[] = [];
  const { co2e, energy, intensity, secondary } = s.total ?? {
    co2e: null,
    energy: null,
    intensity: null,
    secondary: null,
  };
  if (co2e !== null && energy !== null && intensity !== null) {
    notes.push(
      t('In all, {co2e} t of CO₂ equivalent for {energy} MMBtu delivered: {intensity} kg for each MMBtu.', {
        co2e: amount(co2e),
        energy: amount(energy),
        intensity: figure(intensity),
      }),
    );
  }
  if (s.lowest !== null && s.highest !== null && s.lowest.row !== s.highest.row) {
    notes.push(
      t('From {lowest} kg for each MMBtu in row {from} to {highest} kg in row {to}.', {
        lowest: figure(s.lowest.intensity),
        from: s.lowest.row + 1,
        highest: figure(s.highest.intensity),
        to: s.highest.row + 1,
      }),
    );
  }
  if (secondary !== null) {
    notes.push(t('{share} % of it rests on secondary data.', { share: figure(secondary) }));
  }
  return notes;
}

/** That a source reads the column of one before it, which no table is likely to mean. */
function repeatedNotes(f: EmissionForm): string[] {
  return f.sources.flatMap(({ amount: column }, i) => {
    const before = f.sources.findIndex((x) => x.amount === column);
    return column === '' || column === TYPED || before === i
      ? []
      : [t('Sources {a} and {b} read the same column, so it counts twice.', { a: before + 1, b: i + 1 })];
  });
}

/** What a step makes of the cargoes it reads: which have values, what to put right and what they come to. */
export function emissionNotes(s: EmissionSummary, f: EmissionForm, schema: TableSchema): string[] {
  const notes = [
    ...repeatedNotes(f),
    t('Values for {calculated} of {rows, plural, one {# cargo} other {# cargoes}}.', {
      calculated: s.calculated,
      rows: s.rows,
    }),
    ...s.gaps.map((gap) => gapNote(gap, f, schema)),
  ];
  if (s.blanks > 0) {
    notes.push(
      t('{count, plural, one {# empty cell is} other {# empty cells are}} read as none.', { count: s.blanks }),
    );
  }
  if (s.gained !== null) {
    const { row, loaded, delivered } = s.gained.first;
    notes.push(
      t(
        '{count, plural, one {# cargo} other {# cargoes}} delivered more energy than was loaded, which no voyage does: the first is row {row}, with {delivered} MMBtu of {loaded}.',
        { count: s.gained.rows, row: row + 1, delivered: amount(delivered), loaded: amount(loaded) },
      ),
    );
  }
  return [...notes, ...totalNotes(s)];
}
