/** The form of the emissions statements view (SAD decision D-57): what headers propose, what is asked for and which cargoes are stated. */
import { describe, expect, it } from 'vitest';
import {
  detection,
  type CargoFigures,
  type CargoStatement,
  type ColumnSchema,
  type EmissionStatements,
  type LogicalType,
  type Step,
  type TableSchema,
} from '@tw/model';
import { t } from '@tw/ui-shell';
import {
  areAsked,
  chooseCargo,
  emissionSteps,
  gapColumn,
  initialStatements,
  namedTwice,
  sayingColumns,
  statedCargoes,
  statementSettings,
  statementsLack,
  statementsOn,
  sumOf,
  type StatementForm,
} from './statement-form';

/** A table of columns c0, c1…: `Loaded on:date` is of dates, `Energy (MMBtu)` of numbers in MMBtu, `Cargo*` has the role of an ID. */
function table(...headers: string[]): TableSchema {
  const columns = headers.map((header, i): ColumnSchema => {
    const id = header.endsWith('*');
    const [plain = '', type] = header.replace('*', '').split(':');
    const [, name = plain, unit = null] = /^(.*) \((.*)\)$/.exec(plain) ?? [];
    return {
      id: `c${i}`,
      name,
      sourceHeader: [plain],
      sourceIndex: i,
      type: detection<LogicalType>(
        (type as LogicalType | undefined) ?? (unit === null ? 'string' : 'number'),
        'high',
        'test',
        'test',
      ),
      role: detection<ColumnSchema['role']['value']>(id ? 'id' : 'text', 'high', 'test', 'test'),
      unit: detection<string | null>(unit, 'high', 'test', 'test'),
      quantity: null,
      nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
    };
  });
  return { datasetId: 'd1', name: 'Cargoes', columns, rowCount: 3 } as unknown as TableSchema;
}

/** An emissions step that reads the energy delivered in one column and a fuel in another. */
const emissionsStep = (id: string, energy = 'c8', fuel = 'c9'): Step =>
  ({
    id,
    seq: 1,
    kind: 'cargo_emissions',
    delivered: { energy },
    sources: [{ place: 'laden', fuel: 'lng_otto_slow', from: { column: fuel }, data: 'primary' }],
    factors: 'eu-mrv-2023',
    potentials: { set: 'ar5-100' },
    columns: [{ output: 'total_co2e', name: 'Emissions' }],
  }) as Step;
const FILTER = {
  id: 's9',
  seq: 2,
  kind: 'filter',
  predicate: { op: 'not_null', columnId: 'c0' },
} as unknown as Step;
const STEPS = [emissionsStep('s1')];

/** The form proposed for some headers. */
function proposed(...headers: string[]): StatementForm {
  const form = initialStatements(table(...headers), STEPS);
  if (form === null) throw new Error('there is a step, so there is a form');
  return form;
}

describe('what the headers propose', () => {
  it('takes the cargo and every detail from the register of a plant', () => {
    const headers = ['Cargo*', 'Vessel', 'IMO no.:integer', 'Load port', 'Loaded on:date', 'Discharge port'];
    expect(proposed(...headers, 'Delivered on:date', 'Energy loaded (MMBtu)', 'Energy delivered (MMBtu)')).toEqual({
      step: 's1',
      reporter: '',
      cargo: 'c0',
      details: {
        vessel: 'c1',
        imo_number: 'c2',
        load_port: 'c3',
        loaded_on: 'c4',
        discharge_port: 'c5',
        delivered_on: 'c6',
      },
      without: [],
    });
  });

  it('reads other words for them, and no column that says something else', () => {
    const headers = [
      'Cargo grade',
      'Parcel No.:integer',
      'Ship type',
      'LNGC',
      'IMO_Number',
      'Loading commenced:datetime',
      'Port of loading',
      'B/L date:date',
      'Receiver',
      'Discharge window:date',
      'Receiving terminal',
      'Unloading completed:datetime',
    ];
    expect(proposed(...headers)).toMatchObject({
      cargo: 'c1',
      details: {
        vessel: 'c3',
        imo_number: 'c4',
        load_port: 'c6',
        loaded_on: 'c7',
        discharge_port: 'c10',
        delivered_on: 'c11',
      },
    });
  });

  it('takes no amount and no date in place of a name, nor a text in place of a date', () => {
    const headers = ['Cargo (t)', 'Ship (t)', 'Load port arrival:datetime', 'Loaded on', 'Delivered (MMBtu)'];
    expect(proposed(...headers, 'Unloading started:date')).toMatchObject({ cargo: '', details: {} });
    expect(proposed(...headers).details).toEqual({});
  });

  it('names the cargoes by an ID when no header speaks of one, but not by a ship’s', () => {
    expect(proposed('Vessel*', 'IMO:integer*', 'Ref*').cargo).toBe('c2');
    expect(proposed('Vessel*', 'IMO:integer*', 'Remarks').cargo).toBe('');
    // A voyage of one cargo names it, when nothing else does.
    expect(proposed('Vessel', 'Voyage days:integer', 'Voyage No.:integer').cargo).toBe('c2');
    expect(proposed('Voyage*', 'Ref*').cargo).toBe('c1');
    // Of several that speak of a cargo, the ID is its name.
    expect(proposed('Cargo description', 'Cargo no.*').cargo).toBe('c1');
  });

  it('starts with the last step that adds up emissions, and not at all without one', () => {
    const steps = [emissionsStep('s1'), FILTER, emissionsStep('s4')];
    expect(emissionSteps(steps).map(({ step, n }) => [step.id, n])).toEqual([
      ['s1', 1],
      ['s4', 3],
    ]);
    expect(initialStatements(table('Cargo'), steps)?.step).toBe('s4');
    expect(initialStatements(table('Cargo'), [FILTER])).toBeNull();
  });

  it('offers every column but a geometry', () => {
    const schema = table('Cargo', 'Berth:geometry', 'Energy (MMBtu)', 'Firm:boolean');
    expect(sayingColumns(schema).map((c) => c.id)).toEqual(['c0', 'c2', 'c3']);
  });
});

describe('what the form asks for', () => {
  const HEADERS = ['Cargo*', 'Vessel', 'Load port', 'Discharge port'];
  const form: StatementForm = { ...proposed(...HEADERS), reporter: '  Curlew LNG ' };

  it('says what is still to fill in, one thing at a time', () => {
    const empty = { ...form, cargo: '', reporter: ' ' };
    expect(statementsLack(empty, t)).toBe('Choose the column that names each cargo.');
    expect(statementsLack({ ...empty, cargo: 'c0' }, t)).toBe(
      'Type who states the emissions: the name of a company or a person.',
    );
    expect(statementsLack(form, t)).toBeNull();
  });

  it('asks for the name without the blanks around it, and for the details in one order', () => {
    expect(statementSettings(form, null)).toEqual({
      step: 's1',
      reporter: 'Curlew LNG',
      cargo: 'c0',
      details: { vessel: 'c1', load_port: 'c2', discharge_port: 'c3' },
      rows: null,
    });
    const { vessel, ...others } = form.details;
    const again = { ...form, details: { ...others, ...(vessel === undefined ? {} : { vessel }) } };
    expect(Object.keys(again.details)).toEqual(['load_port', 'discharge_port', 'vessel']);
    expect(areAsked(again, statementSettings(form, null))).toBe(true);
  });

  it('knows whether statements are those it asks for, whatever cargoes were taken out', () => {
    const asked = statementSettings(form, null);
    expect(areAsked({ ...form, without: [2] }, asked)).toBe(true);
    expect(areAsked({ ...form, reporter: 'Curlew LNG' }, asked)).toBe(true);
    expect(areAsked({ ...form, reporter: 'Curlew' }, asked)).toBe(false);
    expect(areAsked({ ...form, details: {} }, asked)).toBe(false);
    expect(areAsked({ ...form, step: 's4' }, asked)).toBe(false);
  });

  it('goes on with what a change of the steps leaves of it', () => {
    const steps = [emissionsStep('s7')];
    const schema = table('Cargo*', 'Vessel');
    const now = initialStatements(schema, steps);
    if (now === null) throw new Error('there is a step, so there is a form');
    expect(statementsOn({ ...form, cargo: 'c3' }, schema, steps, now)).toEqual({
      ...form,
      step: 's7',
      cargo: 'c0',
      details: { vessel: 'c1' },
    });
    // A detail that the analyst took out is not proposed again.
    expect(statementsOn({ ...form, details: {} }, schema, steps, now).details).toEqual({});
  });
});

describe('the cargoes', () => {
  const figures = (co2e: number, energy: number) => ({ co2e, energy }) as CargoFigures;
  const cargo = (row: number, name: string, f: CargoFigures | null): CargoStatement =>
    ({
      row,
      cargo: name,
      details: {},
      changes: [],
      ...(f === null ? { figures: null, gap: { reason: 'missing', column: 'Fuel' } } : { figures: f, gap: null }),
    }) as CargoStatement;
  const form = { ...proposed('Cargo*'), reporter: 'Seller' };
  const made: EmissionStatements = {
    datasetId: 'd1',
    name: 'Cargoes',
    settings: statementSettings(form, null),
    emissions: {
      delivered: { energy: 'c8' },
      loaded: 'c7',
      sources: [
        { place: 'production', gas: 'co2e', per: 'leaving', from: { column: 'c5' }, data: 'secondary' },
        { place: 'laden', fuel: 'mdo', from: { value: 12, unit: 't' }, data: 'primary' },
        { place: 'laden', fuel: 'lng_boiler', from: { column: 'c9' }, data: 'primary' },
      ],
      shrinkage: { transmission: { value: 1 }, liquefaction: { column: 'c6' } },
      factors: 'eu-mrv-2023',
      potentials: { set: 'ar5-100' },
    },
    factors: { version: '2027.1', sha256: 'a'.repeat(64) },
    cargoes: [
      cargo(0, 'A-1', figures(30_000, 3_000_000)),
      cargo(1, 'A-2', null),
      cargo(3, 'A-3', figures(10_000, 1_000_000)),
      cargo(4, 'A-3', figures(8_000, 500_000)),
    ],
  };

  it('are stated when they have all their values, but for those taken out', () => {
    const rows = (f: StatementForm) => statedCargoes(f, made).map((c) => c.row);
    expect(rows(form)).toEqual([0, 3, 4]);
    const without = chooseCargo(form, 3, false);
    expect(rows({ ...form, without })).toEqual([0, 4]);
    expect(chooseCargo({ ...form, without }, 3, false)).toEqual([3]);
    expect(chooseCargo({ ...form, without }, 3, true)).toEqual([]);
  });

  it('add up to one figure for each MMBtu that they delivered together', () => {
    // 48,000 t for 4.5 million MMBtu: not the mean of 10, 10 and 16 kg, as the cargoes differ in size.
    const { co2e, energy, intensity } = sumOf(statedCargoes(form, made));
    expect([co2e, energy]).toEqual([48_000, 4_500_000]);
    expect(intensity).toBeCloseTo(10.666_667, 6);
    expect(sumOf([])).toEqual({ co2e: 0, energy: 0, intensity: 0 });
  });

  it('are named when several rows are of one', () => {
    expect(namedTwice(made.cargoes)).toEqual([{ cargo: 'A-3', rows: [3, 4] }]);
    expect(namedTwice(made.cargoes.slice(0, 3))).toEqual([]);
  });

  it('lead to the cell at fault, among the columns that the step reads', () => {
    const names = ['Cargo', 'Fuel', 'x', 'x', 'x', 'Upstream', 'Factor', 'Loaded', 'Delivered', 'Fuel'];
    const schema = table(...names);
    const at = (name: string) => gapColumn(made, name, schema);
    // c1 is called so too, but the step does not read it.
    expect(at('Fuel')).toBe('c9');
    expect(['Cargo', 'Upstream', 'Factor', 'Loaded', 'Delivered'].map(at)).toEqual(['c0', 'c5', 'c6', 'c7', 'c8']);
    // A later step may have given the column another name.
    expect(at('Fuel gas')).toBeNull();
  });
});
