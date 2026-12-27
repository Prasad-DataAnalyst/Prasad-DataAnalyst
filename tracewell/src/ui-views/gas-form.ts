/**
 * The gas-properties dialog's form (SAD decision D-53), turned into the step it records. Pure, so
 * the dialog and the tests share its rules: which columns can hold a share of the gas, the component
 * each header names, the names the new columns start with, and what is still to choose. A header is
 * read for a proposal only, and one that names several components, such as C6+, gets none. No
 * reference temperature is assumed: the form starts with those the dataset works to, or with none.
 */
import {
  GAS_PROPERTIES,
  GAS_SHARE_UNITS,
  statedBasis,
  type ColumnId,
  type ColumnSchema,
  type Conventions,
  type GasComponentList,
  type GasProperty,
  type GasShareUnit,
  type GasSummary,
  type StepInput,
  type TableSchema,
} from '@tw/model';
import { formatList, msg, t } from '@tw/ui-shell';
import { typedNumber } from './typed-number';

/** The composition of a gas, or of an LNG (lng-form.ts). */
export interface CompositionForm {
  /** The component of each column that holds a share; a column without one holds none. */
  components: Readonly<Record<ColumnId, string>>;
  /** What the columns without a unit hold; '' until chosen. */
  unit: GasShareUnit | '';
  /** How many mol% a total may differ from 100 %, as typed. */
  tolerance: string;
}

export interface GasForm extends CompositionForm {
  /** The reference temperatures, °C; null until chosen. */
  combustion: number | null;
  metering: number | null;
  properties: readonly GasProperty[];
  /** The names typed for the properties' columns; one without has the name gasColumnName gives. */
  names: Readonly<Partial<Record<GasProperty, string>>>;
}

/** The properties' names, in English; translated where they are shown. */
export const GAS_PROPERTY_LABELS: Readonly<Record<GasProperty, string>> = {
  gross_volume: msg('Gross calorific value by volume'),
  net_volume: msg('Net calorific value by volume'),
  gross_mass: msg('Gross calorific value by mass'),
  net_mass: msg('Net calorific value by mass'),
  gross_molar: msg('Gross calorific value by mole'),
  net_molar: msg('Net calorific value by mole'),
  gross_wobbe: msg('Gross Wobbe index'),
  net_wobbe: msg('Net Wobbe index'),
  density: msg('Density'),
  relative_density: msg('Relative density (air = 1)'),
  molar_mass: msg('Molar mass'),
  compression_factor: msg('Compression factor'),
  total: msg('Total of the components'),
};

/** What the form calculates at first: what gas is billed and accepted by, and the total that says which rows count. */
const FIRST_PROPERTIES: readonly GasProperty[] = ['gross_volume', 'gross_mass', 'gross_wobbe', 'density', 'total'];

/** The columns that can hold a share of the gas: numbers in %, fraction or ppm, or without a unit. */
export function shareColumns(schema: TableSchema): ColumnSchema[] {
  return schema.columns.filter(
    (c) =>
      (c.type.value === 'number' || c.type.value === 'integer') &&
      (c.unit.value === null || (GAS_SHARE_UNITS as readonly string[]).includes(c.unit.value)),
  );
}

/** A text's words in lower case: letters and digits, with a + or / kept, since C6+ is not hexane. */
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9+/]+/)
    .filter((w) => w !== '');

/** Words of a header that say how its numbers are given rather than what they are of. */
const HOW_GIVEN = new Set(
  'ppm pct percent percentage fraction frac content conc concentration composition component comp analysis normalised normalized norm gas x y v w m'.split(
    ' ',
  ),
);

/** Whether the words are one or more of a component's names in a row, as in "n-Butane (nC4)". */
function areNames(words: readonly string[], names: ReadonlySet<string>): boolean {
  return (
    words.length === 0 ||
    words.some((_, i) => names.has(words.slice(0, i + 1).join('')) && areNames(words.slice(i + 1), names))
  );
}

/** The components a header may name, as listGasComponents gives them. */
export type NamedComponents = Pick<GasComponentList, 'components'>;

/** The component a text names, with nothing else in it but how its numbers are given; null for none. */
export function componentNamed(text: string, list: NamedComponents): string | null {
  const words = wordsOf(text).filter((w) => !HOW_GIVEN.has(w) && statedBasis(w) === null);
  if (words.length === 0) return null;
  const found = list.components.find((c) =>
    areNames(words, new Set([c.id, c.name, ...c.aliases].map((n) => wordsOf(n).join('')))),
  );
  return found?.id ?? null;
}

/**
 * The component proposed for each column whose name, or else its header, names one. Where several
 * columns name the same component, one that states mole fractions comes first and one that states
 * volume fractions last; a column of mass fractions is not proposed.
 */
export function proposedComponents(schema: TableSchema, list: NamedComponents): Record<ColumnId, string> {
  const best = new Map<string, { column: ColumnId; rank: number }>();
  for (const c of shareColumns(schema)) {
    const header = c.sourceHeader.join(' ');
    const basis = statedBasis(c.name) ?? statedBasis(header);
    const component = componentNamed(c.name, list) ?? componentNamed(header, list);
    if (component === null || basis === 'mass') continue;
    const rank = basis === 'mole' ? 2 : basis === null ? 1 : 0;
    if (rank > (best.get(component)?.rank ?? -1)) best.set(component, { column: c.id, rank });
  }
  return Object.fromEntries([...best].map(([component, { column }]) => [column, component]));
}

/** Where the form starts, for a dataset that works to `conventions`. */
export function initialGas(schema: TableSchema, list: NamedComponents, conventions: Conventions): GasForm {
  return {
    components: proposedComponents(schema, list),
    unit: '',
    combustion: conventions.combustionTemperature,
    metering: conventions.meteringTemperature,
    tolerance: '1',
    properties: FIRST_PROPERTIES,
    names: {},
  };
}

/** The columns of the composition, in the table's order. */
export function composition(f: CompositionForm, schema: TableSchema): ColumnSchema[] {
  return shareColumns(schema).filter((c) => f.components[c.id] !== undefined);
}

/** Whether a column of the composition has no unit, so that the step must say what those hold. */
export function lacksUnit(f: CompositionForm, schema: TableSchema): boolean {
  return composition(f, schema).some((c) => c.unit.value === null);
}

/** What is still to choose of a composition; null when it is whole. */
export function compositionLacks(f: CompositionForm, schema: TableSchema): string | null {
  if (composition(f, schema).length === 0) return t('Give each column of the composition its component.');
  if (lacksUnit(f, schema) && f.unit === '') return t('Choose what the columns without a unit hold.');
  return null;
}

/** A composition as a step records it. */
export function compositionOf(f: CompositionForm, schema: TableSchema) {
  return {
    components: composition(f, schema).map((c) => ({ component: f.components[c.id] ?? '', column: c.id })),
    ...(lacksUnit(f, schema) && f.unit !== '' ? { unit: f.unit } : {}),
    tolerance: typedNumber(f.tolerance),
  };
}

/** Reference temperatures as a column's name states them: 25/0 °C, 15 °C, 60 °F. */
function temperatures(...of: (number | null)[]): string {
  const known = of.filter((x): x is number => x !== null);
  if (known.length < of.length) return '';
  // 15.55 °C stands for 60 °F, and those who meter at it say so.
  const fahrenheit = known.map((x) => x === 15.55);
  if (fahrenheit.every((x) => x)) return ` ${known.map(() => 60).join('/')} °F`;
  if (fahrenheit.some((x) => x)) return ` ${known.map((x) => (x === 15.55 ? '60 °F' : `${x} °C`)).join('/')}`;
  return ` ${known.join('/')} °C`;
}

/**
 * The name a property's column starts with. A calorific value means nothing without its reference
 * temperatures, so each name states those its values depend on, combustion before metering. The
 * names go into the data, so they are in English in every language of the interface.
 */
export function gasColumnName(p: GasProperty, combustion: number | null, metering: number | null): string {
  const [both, burned, metered] = [
    temperatures(combustion, metering),
    temperatures(combustion),
    temperatures(metering),
  ];
  switch (p) {
    case 'gross_volume':
      return `GCV${both}`;
    case 'net_volume':
      return `NCV${both}`;
    case 'gross_mass':
      return `GCV by mass${burned}`;
    case 'net_mass':
      return `NCV by mass${burned}`;
    case 'gross_molar':
      return `GCV by mole${burned}`;
    case 'net_molar':
      return `NCV by mole${burned}`;
    case 'gross_wobbe':
      return `Wobbe index${both}`;
    case 'net_wobbe':
      return `Net Wobbe index${both}`;
    case 'density':
      return `Density${metered}`;
    case 'relative_density':
      return `Relative density${metered}`;
    case 'molar_mass':
      return 'Molar mass';
    case 'compression_factor':
      return `Compression factor${metered}`;
    case 'total':
      return 'Component total';
  }
}

/** A property's column name: as typed, or the one it starts with. */
export function nameOf(f: GasForm, p: GasProperty): string {
  return f.names[p] ?? gasColumnName(p, f.combustion, f.metering);
}

export type FormResult = { ok: true; step: StepInput } | { ok: false; message: string };

/** The step the form records, or what to choose first; the engine has the last word on the rest. */
export function gasStep(f: GasForm, schema: TableSchema): FormResult {
  const lacks = compositionLacks(f, schema);
  if (lacks !== null) return { ok: false, message: lacks };
  if (f.combustion === null || f.metering === null) {
    return { ok: false, message: t('Choose the reference temperatures of combustion and metering.') };
  }
  if (f.properties.length === 0) return { ok: false, message: t('Choose at least one property.') };
  return {
    ok: true,
    step: {
      kind: 'gas_properties',
      ...compositionOf(f, schema),
      combustionTemperature: f.combustion,
      meteringTemperature: f.metering,
      columns: GAS_PROPERTIES.filter((p) => f.properties.includes(p)).map((property) => ({
        property,
        name: nameOf(f, property),
      })),
    },
  };
}

/** What a step makes of the rows it reads: a sentence for each thing to know, and none for what is not there. */
export function gasNotes(g: GasSummary, tolerance: number): string[] {
  const notes = [
    t('Properties for {calculated} of {rows, plural, one {# row} other {# rows}}.', {
      calculated: g.calculated,
      rows: g.rows,
    }),
  ];
  if (g.largest !== null) {
    notes.push(
      t('Their totals differ from 100 % by at most {most} mol%.', { most: Math.round(g.largest * 10_000) / 10_000 }),
    );
  }
  if (g.firstOutside !== null) {
    const { row, total } = g.firstOutside;
    notes.push(
      t(
        '{count, plural, one {# row does} other {# rows do}} not add up to within {tolerance} mol% of 100 % and so {count, plural, one {has} other {have}} no properties: the first, row {row}, adds up to {total} %.',
        {
          count: g.outside,
          tolerance,
          row: row + 1,
          total: totalNoted(total),
        },
      ),
    );
  }
  if (g.negative > 0) {
    notes.push(
      t('{count, plural, one {# row has} other {# rows have}} a negative share and so no properties.', {
        count: g.negative,
      }),
    );
  }
  if (g.empty > 0) {
    notes.push(
      t('{count, plural, one {# row has} other {# rows have}} no share at all and so no properties.', {
        count: g.empty,
      }),
    );
  }
  if (g.blanks > 0) notes.push(blanksNote(g.blanks));
  if (g.compressed > 0) {
    notes.push(
      t(
        '{count, plural, one {# row has} other {# rows have}} a compression factor of 0.9 or less, where {standard} gives no value by volume.',
        { count: g.compressed, standard: g.standard },
      ),
    );
  }
  if (g.byVolume.length > 0) notes.push(byVolumeNote(g.byVolume));
  return notes;
}

/** What an empty cell of a composition is read as. */
export const blanksNote = (count: number): string =>
  t('{count, plural, one {# empty cell is} other {# empty cells are}} read as none of the component.', { count });

/** What the columns of volume fractions are read as. */
export const byVolumeNote = (columns: readonly string[]): string =>
  t(
    '{columns}: volume fractions, read as mole fractions. For an ideal gas they are the same, and for a real gas nearly.',
    { columns: formatList(columns) },
  );

/** A total as a note writes it: in full, unless it is beyond reason. */
export const totalNoted = (total: number): number | string => (total < 1e9 ? total : total.toPrecision(6));
