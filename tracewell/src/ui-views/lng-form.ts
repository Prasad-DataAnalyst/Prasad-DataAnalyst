/**
 * The LNG dialog's form (SAD decision D-54), turned into the step it records. Pure, so the dialog
 * and the tests share its rules: the columns that can hold each value, those the headers propose,
 * what the settings leave to calculate, the names the new columns start with, and what is still to
 * choose. A header is read for a proposal only. Whether the LNG was loaded or unloaded, the
 * reference temperatures, what the displaced gas is taken as and the unit of the energies are never
 * assumed: the form starts with those the dataset works to, or with none.
 */
import {
  LNG_OUTPUTS,
  lngCalculates,
  type ColumnId,
  type ColumnSchema,
  type Conventions,
  type GasComponentInfo,
  type GasComponentList,
  type LngEnergyUnit,
  type LngGap,
  type LngLimits,
  type LngOutput,
  type LngSettings,
  type LngSummary,
  type LngTransfer,
  type LngVapourGas,
  type QuantityKind,
  type TableSchema,
} from '@tw/model';
import { msg, t } from '@tw/ui-shell';
import {
  blanksNote,
  byVolumeNote,
  compositionLacks,
  compositionOf,
  gasColumnName,
  proposedComponents,
  totalNoted,
  type CompositionForm,
  type FormResult,
} from './gas-form';

/** What the step reads a column for, besides the components. */
export type LngUse =
  | 'transferred'
  | 'before'
  | 'after'
  | 'temperature'
  | 'density'
  | 'grossMass'
  | 'vapourEnergy'
  | 'vapourTemperature'
  | 'vapourPressure'
  | 'atmosphere'
  | 'engineRoom'
  | 'statedDensity'
  | 'statedGrossMass'
  | 'statedEnergy';

interface Use {
  /** In English; translated where it is shown. */
  label: string;
  quantities: readonly QuantityKind[];
  /** A unit it may be in, for a table with no column in any. */
  unit: string;
  /** What a header says that proposes the column. */
  named: RegExp;
}

export const LNG_USES: Readonly<Record<LngUse, Use>> = {
  before: {
    label: msg('Volume on board before'),
    quantities: ['volume'],
    unit: 'm3',
    named: /before|opening|initial|arriv/,
  },
  after: {
    label: msg('Volume on board after'),
    quantities: ['volume'],
    unit: 'm3',
    named: /after|closing|final|depart/,
  },
  transferred: {
    label: msg('Volume transferred'),
    quantities: ['volume'],
    unit: 'm3',
    named: /transfer|deliver|receiv|load|discharg|net|volume/,
  },
  vapourTemperature: {
    label: msg('Temperature of the displaced gas'),
    quantities: ['temperature'],
    unit: 'degC',
    named: /gas|vapou?r/,
  },
  temperature: {
    label: msg('Temperature of the LNG'),
    quantities: ['temperature'],
    unit: 'degC',
    named: /lng|liquid|cargo/,
  },
  atmosphere: {
    label: msg('Atmospheric pressure'),
    quantities: ['pressure_abs'],
    unit: 'mbar',
    named: /atmos|barom|ambient/,
  },
  vapourPressure: {
    label: msg('Pressure of the displaced gas'),
    quantities: ['pressure_abs', 'pressure_gauge'],
    unit: 'mbar',
    named: /gas|vapou?r|tank/,
  },
  engineRoom: {
    label: msg('Energy of the gas to the engine room'),
    quantities: ['energy'],
    unit: 'MMBtu',
    named: /engine|gcu|burn|consum|fuel/,
  },
  vapourEnergy: {
    label: msg('Energy of the displaced gas'),
    quantities: ['energy'],
    unit: 'MMBtu',
    named: /displac|return|vapou?r/,
  },
  statedEnergy: {
    label: msg('Stated energy'),
    quantities: ['energy'],
    unit: 'MMBtu',
    named: /stated|certif|report|invoice|bill|deliver|receiv|transfer|load|discharg|quantity|qty|^energy$/,
  },
  density: { label: msg('Density'), quantities: ['density'], unit: 'kg/m3', named: /(?:)/ },
  grossMass: {
    label: msg('Gross calorific value by mass'),
    quantities: ['calorific_mass'],
    unit: 'MJ/kg',
    named: /(?:)/,
  },
  statedDensity: { label: msg('Stated density'), quantities: ['density'], unit: 'kg/m3', named: /(?:)/ },
  statedGrossMass: {
    label: msg('Stated calorific value'),
    quantities: ['calorific_mass'],
    unit: 'MJ/kg',
    named: /(?:)/,
  },
};

/** Uses that no step has together: a column proposed for one is still free for the other. */
const NEVER_WITH: Readonly<Partial<Record<LngUse, LngUse>>> = {
  statedDensity: 'density',
  statedGrossMass: 'grossMass',
};

export interface LngForm extends CompositionForm {
  transfer: LngTransfer | '';
  /** The volume as transferred, or that on board before and after. */
  volume: 'transferred' | 'gauged';
  /** The density and the calorific value from the composition, or from columns that state them. */
  quality: 'composition' | 'stated';
  combustion: number | null;
  /** The energy of the displaced gas from its state, from a column that states it, or not deducted; '' until chosen. */
  vapour: 'state' | 'stated' | 'none' | '';
  gas: LngVapourGas | '';
  metering: number | null;
  /** The column chosen for each use; one that the other choices do not need stays and is not read. */
  columns: Readonly<Partial<Record<LngUse, ColumnId>>>;
  energyUnit: LngEnergyUnit | '';
  outputs: readonly LngOutput[];
  /** The names typed for the new columns; one without has the name lngColumnName gives. */
  names: Readonly<Partial<Record<LngOutput, string>>>;
}

/** The calculated values' names, in English; translated where they are shown. */
export const LNG_OUTPUT_LABELS: Readonly<Record<LngOutput, string>> = {
  delivered_energy: msg('Energy delivered'),
  energy_deviation: msg('Stated energy: deviation from the calculated'),
  energy_difference: msg('Stated energy: difference from the calculated'),
  density: msg('Density of the LNG'),
  density_deviation: msg('Stated density: deviation from the calculated'),
  gross_mass: msg('Gross calorific value by mass'),
  gross_mass_deviation: msg('Stated calorific value: deviation from the calculated'),
  volume: msg('Volume transferred'),
  mass: msg('Mass of the LNG, its volume times its density'),
  lng_energy: msg('Energy of the LNG, before the gas is deducted'),
  vapour_energy: msg('Energy of the displaced gas'),
};

/** What the form calculates at first, as far as its choices allow: the energy, what it is made of and each deviation. */
const FIRST_OUTPUTS: readonly LngOutput[] = LNG_OUTPUTS.filter((o) => !['volume', 'mass', 'lng_energy'].includes(o));

/** The columns that can be read for a use: numbers in a unit of its quantity. */
export function columnsFor(use: LngUse, schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(
    (c) =>
      (c.type.value === 'number' || c.type.value === 'integer') &&
      c.quantity !== null &&
      LNG_USES[use].quantities.includes(c.quantity),
  );
}

/** The column each use is proposed, by its name or else its header; none is proposed for two uses of one step. */
export function proposedColumns(schema: TableSchema): Partial<Record<LngUse, ColumnId>> {
  const out: Partial<Record<LngUse, ColumnId>> = {};
  for (const [use, { named }] of Object.entries(LNG_USES) as [LngUse, Use][]) {
    const other = NEVER_WITH[use];
    const taken = new Set(Object.values(out).filter((id) => other === undefined || id !== out[other]));
    const found = columnsFor(use, schema).find(
      (c) => !taken.has(c.id) && [c.name, c.sourceHeader.join(' ')].some((name) => named.test(name.toLowerCase())),
    );
    if (found !== undefined) out[use] = found.id;
  }
  return out;
}

/** The components the density method takes, as the list names them. */
export function lngComponents(list: GasComponentList): GasComponentInfo[] {
  const taken = new Set(list.lng.components.map((c) => c.id));
  return list.components.filter((c) => taken.has(c.id));
}

/** Where the form starts, for a dataset that works to `conventions`. */
export function initialLng(schema: TableSchema, list: GasComponentList, conventions: Conventions): LngForm {
  const components = proposedComponents(schema, { components: lngComponents(list) });
  const columns = proposedColumns(schema);
  const has = (...uses: LngUse[]) => uses.every((u) => columns[u] !== undefined);
  return {
    transfer: '',
    volume: has('before', 'after') ? 'gauged' : 'transferred',
    quality: Object.keys(components).length === 0 && has('density', 'grossMass') ? 'stated' : 'composition',
    components,
    unit: '',
    tolerance: '1',
    combustion: conventions.combustionTemperature,
    vapour: has('vapourTemperature', 'vapourPressure') ? 'state' : has('vapourEnergy') ? 'stated' : '',
    gas: '',
    metering: conventions.meteringTemperature,
    columns,
    energyUnit: conventions.energyUnit ?? '',
    outputs: FIRST_OUTPUTS,
    names: {},
  };
}

/** Whether the column of the gas's pressure states a gauge pressure, to which the atmospheric one is added. */
export function isGauge(f: LngForm, schema: TableSchema): boolean {
  return schema.columns.find((c) => c.id === f.columns.vapourPressure)?.quantity === 'pressure_gauge';
}

/** What the gas may be taken as: in equilibrium with the LNG only when the composition is read. */
export const gasesFor = (f: LngForm): readonly LngVapourGas[] =>
  f.quality === 'composition' ? ['methane', 'equilibrium'] : ['methane'];

/** The settings the form stands for, with '' in place of a column still to choose. */
function settingsOf(f: LngForm, schema: TableSchema): LngSettings {
  const id = (use: LngUse): ColumnId => f.columns[use] ?? '';
  const composed = f.quality === 'composition';
  const { statedDensity, statedGrossMass, statedEnergy } = f.columns;
  const stated = {
    ...(composed && statedDensity !== undefined ? { density: statedDensity } : {}),
    ...(composed && statedGrossMass !== undefined ? { grossMass: statedGrossMass } : {}),
    ...(statedEnergy === undefined ? {} : { energy: statedEnergy }),
  };
  return {
    volume: f.volume === 'gauged' ? { before: id('before'), after: id('after') } : { transferred: id('transferred') },
    quality: composed
      ? { ...compositionOf(f, schema), temperature: id('temperature') }
      : { density: id('density'), grossMass: id('grossMass') },
    ...(f.vapour === 'stated' ? { vapour: { energy: id('vapourEnergy') } } : {}),
    ...(f.vapour === 'state'
      ? {
          vapour: {
            temperature: id('vapourTemperature'),
            pressure: id('vapourPressure'),
            ...(isGauge(f, schema) ? { atmosphere: id('atmosphere') } : {}),
            gas: f.gas === '' ? 'methane' : f.gas,
            meteringTemperature: f.metering ?? 0,
          },
        }
      : {}),
    ...(Object.keys(stated).length === 0 ? {} : { stated }),
  };
}

/** The values that the form's choices leave to calculate, in the order the form lists them. */
export function calculable(f: LngForm, schema: TableSchema): LngOutput[] {
  const settings = settingsOf(f, schema);
  return LNG_OUTPUTS.filter((o) => lngCalculates(o, settings));
}

/**
 * The name a value's column starts with: that it is calculated, beside the stated one, and for a
 * calorific value the reference temperature it depends on. The names go into the data, so they are
 * in English in every language of the interface.
 */
export function lngColumnName(output: LngOutput, combustion: number | null): string {
  switch (output) {
    case 'delivered_energy':
      return 'Calculated energy';
    case 'energy_deviation':
      return 'Energy deviation';
    case 'energy_difference':
      return 'Energy difference';
    case 'density':
      return 'Calculated density';
    case 'density_deviation':
      return 'Density deviation';
    case 'gross_mass':
      return `Calculated ${gasColumnName('gross_mass', combustion, null)}`;
    case 'gross_mass_deviation':
      return 'GCV deviation';
    case 'volume':
      return 'Calculated volume';
    case 'mass':
      return 'Calculated mass';
    case 'lng_energy':
      return 'Calculated LNG energy';
    case 'vapour_energy':
      return 'Calculated gas energy';
  }
}

/** The name of a value's column: as typed, or the one it starts with. */
export function lngNameOf(f: LngForm, output: LngOutput): string {
  return f.names[output] ?? lngColumnName(output, f.combustion);
}

/** The first thing still to choose, in the order of the form; null when nothing is. */
function lngLacks(f: LngForm, schema: TableSchema): string | null {
  const lacks = (...uses: LngUse[]) => uses.some((u) => f.columns[u] === undefined);
  if (f.transfer === '') return t('Choose whether the LNG was loaded or unloaded.');
  if (f.volume === 'gauged' && lacks('before', 'after')) {
    return t('Choose the columns of the volumes on board before and after.');
  }
  if (f.volume === 'transferred' && lacks('transferred')) return t('Choose the column of the volume transferred.');
  if (f.quality === 'composition') {
    const composition = compositionLacks(f, schema);
    if (composition !== null) return composition;
    if (lacks('temperature')) return t('Choose the column of the temperature of the LNG.');
  } else if (lacks('density', 'grossMass')) {
    return t('Choose the columns of the density and the calorific value.');
  }
  if (f.combustion === null) return t('Choose the reference temperature of combustion.');
  if (f.vapour === '') return t('Choose where the energy of the displaced gas comes from.');
  if (f.vapour === 'stated' && lacks('vapourEnergy')) return t('Choose the column of the energy of the displaced gas.');
  if (f.vapour === 'state') {
    if (lacks('vapourTemperature', 'vapourPressure')) {
      return t('Choose the columns of the temperature and the pressure of the displaced gas.');
    }
    if (isGauge(f, schema) && lacks('atmosphere')) {
      return t('Choose the column of the atmospheric pressure, which is added to a gauge pressure.');
    }
    if (f.gas === '' || !gasesFor(f).includes(f.gas)) return t('Choose what the displaced gas is taken as.');
    if (f.metering === null) return t('Choose the reference temperature of metering.');
  }
  if (f.energyUnit === '') return t('Choose the unit of the energies.');
  return null;
}

/** The step the form records, or what to choose first; the engine has the last word on the rest. */
export function lngStep(f: LngForm, schema: TableSchema): FormResult {
  const message = lngLacks(f, schema);
  if (message !== null) return { ok: false, message };
  const outputs = calculable(f, schema).filter((o) => f.outputs.includes(o));
  if (outputs.length === 0) return { ok: false, message: t('Choose at least one value.') };
  const { engineRoom } = f.columns;
  return {
    ok: true,
    step: {
      kind: 'lng_energy',
      transfer: f.transfer as LngTransfer,
      ...settingsOf(f, schema),
      combustionTemperature: f.combustion as number,
      ...(engineRoom === undefined ? {} : { engineRoom }),
      energyUnit: f.energyUnit as LngEnergyUnit,
      columns: outputs.map((output) => ({ output, name: lngNameOf(f, output) })),
    },
  };
}

/** A calculated number as a note writes it, to so many digits: what comes after them is not known. */
const digits = (x: number, n: number): number => Number(x.toPrecision(n));

/** What is outside the density method in the first row that is, and what the method takes. */
function limitNote({ rows: count, first }: LngGap, limits: LngLimits): string {
  const of = { count, row: first.row + 1, value: digits(first.value ?? 0, 6) };
  switch (first.limit) {
    case 'methane':
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, has {value} mol% of methane, and the method takes LNG with more than {limit} mol%.',
        { ...of, limit: limits.methaneAbove },
      );
    case 'butanes':
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, has {value} mol% of butanes, and the method takes LNG with less than {limit} mol%.',
        { ...of, limit: limits.butanesBelow },
      );
    case 'pentanes':
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, has {value} mol% of pentanes and hexane, and the method takes LNG with less than {limit} mol%.',
        { ...of, limit: limits.pentanesBelow },
      );
    case 'nitrogen':
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, has {value} mol% of nitrogen and other inert gases, and the method takes LNG with less than {limit} mol%.',
        { ...of, limit: limits.nitrogenBelow },
      );
    case 'molar_mass':
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, has a molar mass of {value} kg/kmol, and the method takes LNG from {from} to {to} kg/kmol.',
        { ...of, ...limits.molarMass },
      );
    default:
      return t(
        '{count, plural, one {# row is} other {# rows are}} outside the density method: the first, row {row}, is at {value} K ({celsius} °C), and the method takes LNG from {from} K to below {below} K ({limit} °C).',
        {
          ...of,
          ...limits.temperature,
          celsius: digits((first.value ?? 0) - 273.15, 6),
          limit: digits(limits.temperature.below - 273.15, 6),
        },
      );
  }
}

/** Why rows have no energy, with the first of them. */
function gapNote(gap: LngGap, loaded: boolean, tolerance: number, limits: LngLimits): string {
  const { reason, rows: count, first } = gap;
  const of = { count, row: first.row + 1, column: first.column ?? '' };
  switch (reason) {
    case 'missing':
      return t(
        '{count, plural, one {# row lacks} other {# rows lack}} a value the energy needs: the first, row {row}, has none in {column}.',
        of,
      );
    case 'impossible':
      return t(
        '{count, plural, one {# row has} other {# rows have}} a value that cannot be: the first, row {row}, has {value} in {column}.',
        { ...of, value: first.value ?? 0 },
      );
    case 'direction':
      return loaded
        ? t(
            'In {count, plural, one {# row} other {# rows}} the volume on board does not rise, though the LNG was loaded: in the first, row {row}, it changes by {value} m³.',
            { ...of, value: digits(first.value ?? 0, 9) },
          )
        : t(
            'In {count, plural, one {# row} other {# rows}} the volume on board does not fall, though the LNG was unloaded: in the first, row {row}, it changes by {value} m³.',
            { ...of, value: digits(first.value ?? 0, 9) },
          );
    case 'outside':
      return t(
        '{count, plural, one {# row does} other {# rows do}} not add up to within {tolerance} mol% of 100 %: the first, row {row}, adds up to {total} %.',
        { ...of, tolerance, total: totalNoted(first.value ?? 0) },
      );
    case 'limits':
      return limitNote(gap, limits);
  }
}

/** What a step makes of the rows it reads: a sentence for each thing to know, and none for what is not there. */
export function lngNotes(
  s: LngSummary,
  step: { transfer: LngTransfer; quality: LngSettings['quality'] },
  limits: LngLimits,
): string[] {
  const unit = s.energyUnit;
  const notes = [
    s.total === null
      ? t('An energy for {calculated} of {rows, plural, one {# row} other {# rows}}.', {
          calculated: s.calculated,
          rows: s.rows,
        })
      : t('An energy for {calculated} of {rows, plural, one {# row} other {# rows}}, {total} {unit} together.', {
          calculated: s.calculated,
          rows: s.rows,
          total: digits(s.total, 9),
          unit,
        }),
  ];
  const { stated } = s;
  if (stated !== null && stated.stated !== null && stated.calculated !== null) {
    notes.push(
      t(
        '{count, plural, one {# row states its} other {# rows state their}} energy: {stated} {unit} together, against {calculated} {unit} calculated for the same, a deviation of {deviation} %.',
        {
          count: stated.rows,
          stated: digits(stated.stated, 9),
          calculated: digits(stated.calculated, 9),
          unit,
          deviation: digits(((stated.stated - stated.calculated) / stated.calculated) * 100, 3),
        },
      ),
    );
  }
  if (stated !== null && stated.largest !== null && stated.rows > 1) {
    notes.push(
      t('The largest deviation is {deviation} %, in row {row}.', {
        deviation: digits(stated.largest.deviation, 3),
        row: stated.largest.row + 1,
      }),
    );
  }
  const tolerance = 'tolerance' in step.quality ? step.quality.tolerance : 0;
  notes.push(...s.gaps.map((g) => gapNote(g, step.transfer === 'loading', tolerance, limits)));
  if (s.blanks > 0) notes.push(blanksNote(s.blanks));
  if (s.noEngineRoom > 0) {
    notes.push(
      t('{count, plural, one {# row states} other {# rows state}} no gas to the engine room, which is read as none.', {
        count: s.noEngineRoom,
      }),
    );
  }
  if (s.byVolume.length > 0) notes.push(byVolumeNote(s.byVolume));
  return notes;
}
