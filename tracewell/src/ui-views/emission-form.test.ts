/** The form of the emissions dialog (SAD decision D-57): what headers propose, what is asked for, the step and what is said of its cargoes. */
import { describe, expect, it } from 'vitest';
import {
  EMISSION_GASES,
  EMISSION_OUTPUTS,
  EMISSION_PLACES,
  MARINE_FUELS,
  detection,
  type ColumnSchema,
  type EmissionGap,
  type EmissionSummary,
  type LogicalType,
  type QuantityKind,
  type TableSchema,
  type UnitInfo,
} from '@tw/model';
import {
  EMISSION_OUTPUT_LABELS,
  GAS_LABELS,
  NEW_SOURCE,
  PLACE_LABELS,
  TYPED,
  amountColumns,
  amountUnits,
  asksEnergy,
  calculable,
  cargoColumns,
  commonData,
  emissionColumnName,
  emissionNeeds,
  emissionNotes,
  emissionStep,
  initialEmissions,
  isForEnergy,
  settled,
  shrinkageColumns,
  whatAt,
  type EmissionForm,
  type SourceForm,
} from './emission-form';

/** The units these tests use, with their quantities. */
const UNITS: readonly UnitInfo[] = (
  [
    ['t', 'mass'],
    ['kg', 'mass'],
    ['tCO2e', 'mass_co2e'],
    ['kgCO2e', 'mass_co2e'],
    ['g/MMBtu', 'mass_per_energy'],
    ['kgCO2e/MMBtu', 'co2e_per_energy'],
    ['MMBtu', 'energy'],
    ['MWh', 'energy'],
    ['%', 'fraction'],
    ['m3', 'volume'],
  ] as [string, QuantityKind][]
).map(([code, quantity]) => ({ code, label: code, quantity, convention: null }) as UnitInfo);

/** A table of columns c0, c1…: `LNG (t)` holds numbers in t, `Factor` numbers without a unit and `Ship :text` texts. */
function table(...headers: string[]): TableSchema {
  const columns = headers.map((header, i): ColumnSchema => {
    const [, plain = header, text] = /^(.*) :(text)$/.exec(header) ?? [];
    const [, name = plain, unit = null] = /^(.*) \((.*)\)$/.exec(plain) ?? [];
    return {
      id: `c${i}`,
      name,
      sourceHeader: [plain],
      sourceIndex: i,
      type: detection<LogicalType>(text === undefined ? 'number' : 'string', 'high', 'test', 'test'),
      role: detection<ColumnSchema['role']['value']>('measure', 'high', 'test', 'test'),
      unit: detection<string | null>(unit, 'high', 'test', 'test'),
      quantity: UNITS.find((u) => u.code === unit)?.quantity ?? null,
      nullMarkers: detection<string[]>([], 'high', 'test', 'test'),
    } as ColumnSchema;
  });
  return {
    datasetId: 'd1',
    name: 'cargoes',
    source: { fileId: 'f', fileName: 'cargoes.csv', format: 'csv' },
    rowCount: 3,
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  };
}

/** The columns of a plant's register, as csv_lng_emissions_register.csv has them. */
const REGISTER = table(
  'Cargo :text', // c0
  'Energy loaded (MMBtu)',
  'Energy delivered (MMBtu)',
  'LNG delivered (t)',
  'Upstream (kgCO2e/MMBtu)',
  'Pipeline (kgCO2e/MMBtu)', // c5
  'Pipeline shrinkage',
  'Plant shrinkage',
  'Plant emissions (tCO2e)',
  'Plant methane (kg)',
  'Main engine gas ballast (t)', // c10
  'Generator gas ballast (t)',
  'MGO ballast (t)',
  'Main engine gas laden (t)',
  'Generator gas laden (t)',
  'MGO laden (t)', // c15
  'Mast venting laden (kg)',
  'Stated (kgCO2e/MMBtu)',
);
const register = initialEmissions(REGISTER);

/** The place and the fuel or gas proposed for each header, and the header of each column of the cargo. */
function proposed(...headers: string[]): { cargo: Record<string, string | undefined>; sources: string[][] } {
  const { columns, sources } = initialEmissions(table(...headers));
  const header = (id: string) => (id === '' ? '' : (headers[Number(id.slice(1))] ?? ''));
  return {
    cargo: Object.fromEntries(Object.entries(columns).map(([use, id]) => [use, header(id)])),
    sources: sources.map((x) => [x.place, x.what, header(x.amount)]),
  };
}

const step = (f: EmissionForm, schema = REGISTER) => {
  const r = emissionStep(f, schema, UNITS);
  return r.ok ? r.step : r.message;
};
/** The form with the source at `i` changed. */
const change = (f: EmissionForm, i: number, patch: Partial<SourceForm>): EmissionForm => ({
  ...f,
  sources: f.sources.map((x, at) => (at === i ? { ...x, ...patch } : x)),
});

/** The register's form with every choice made that it asks for. */
const READY: EmissionForm = {
  ...register,
  sources: register.sources.map((x, i) => ({
    ...x,
    data: i < 2 ? ('secondary' as const) : ('primary' as const),
    ...(i < 2 ? { per: 'leaving' as const } : {}),
    ...(i === 3 ? { what: 'ch4_of_co2e' as const } : {}),
    ...(i === 4 || i === 7 ? { what: 'lng_otto_slow' as const } : {}),
    ...(i === 5 || i === 8 ? { what: 'lng_otto_medium' as const } : {}),
    ...(i === 10 ? { what: 'ch4' as const, blank: true } : {}),
  })),
  factors: 'eu-mrv-2023',
  potentials: 'ar5-100',
};

describe('what the form proposes', () => {
  it('are the columns whose headers say where and what, in the order of the chain', () => {
    expect(register).toMatchObject({
      columns: { energy: 'c2', loaded: 'c1', mass: 'c3' },
      shrinkage: { transmission: { amount: 'c6', typed: '' }, liquefaction: { amount: 'c7', typed: '' } },
      // Which table and which potentials the statement follows is asked, whatever the file says.
      factors: '',
      potentials: '',
    });
    expect(register.sources.map((x) => [x.place, x.what, x.amount])).toEqual([
      ['production', 'co2e', 'c4'],
      ['transmission', 'co2e', 'c5'],
      ['liquefaction', 'co2e', 'c8'],
      // Methane beside a CO₂ equivalent of the same place is a part of it or comes on top: that is asked.
      ['liquefaction', '', 'c9'],
      // So is the kind of engine, on which the methane that slips depends.
      ['ballast', '', 'c10'],
      ['ballast', '', 'c11'],
      ['ballast', 'mdo', 'c12'],
      ['laden', '', 'c13'],
      ['laden', '', 'c14'],
      ['laden', 'mdo', 'c15'],
      ['laden', '', 'c16'],
    ]);
    // Nothing is said for the one who states it: for which energy, whose data, and what an empty cell means.
    for (const x of register.sources) expect(x).toMatchObject({ per: '', data: '', blank: false, slip: '', co2: '' });
  });

  it('follows the words of other tables', () => {
    expect(
      proposed(
        ...['HFO ballast leg (t)', 'vlsfo_laden_t (t)', 'LSMGO laden (t)', 'BOG burned in ME-GI, laden (t)'],
        ...['GCU gas laden (t)', 'X-DF gas ballast (t)', 'DFDE gas, loaded voyage (t)', 'LNG boiler fuel ballast (t)'],
        ...['LFO laden (t)', 'Energy unloaded (MWh)', 'Energy at loading (MWh)', 'LNG (t)'],
      ),
    ).toEqual({
      cargo: { energy: 'Energy unloaded (MWh)', loaded: 'Energy at loading (MWh)', mass: 'LNG (t)' },
      sources: [
        ['ballast', 'hfo', 'HFO ballast leg (t)'],
        ['ballast', 'lng_otto_slow', 'X-DF gas ballast (t)'],
        ['ballast', 'lng_boiler', 'LNG boiler fuel ballast (t)'],
        // The sulphur of a fuel oil does not say its grade, on which its factor depends.
        ['laden', '', 'vlsfo_laden_t (t)'],
        ['laden', 'mdo', 'LSMGO laden (t)'],
        ['laden', 'lng_diesel_slow', 'BOG burned in ME-GI, laden (t)'],
        ['laden', 'lng_boiler', 'GCU gas laden (t)'],
        ['laden', 'lng_otto_medium', 'DFDE gas, loaded voyage (t)'],
        ['laden', 'lfo', 'LFO laden (t)'],
      ],
    });
    expect(
      proposed(
        ...['Before loading (kgCO2e/MMBtu)', 'Voyage CO₂ (t)', 'Voyage CH4 (kg)', 'Voyage N2O (kg)'],
        ...['LNG production GHG (t)', 'Gas processing (tCO2e)', 'Transmission methane (kg)', 'Gas compressors (t)'],
        ...['Ship emissions (tCO2e)', 'Flared (t)'],
      ).sources,
    ).toEqual([
      ['production', 'co2e', 'Gas processing (tCO2e)'],
      ['transmission', 'ch4', 'Transmission methane (kg)'],
      ['liquefaction', 'co2e', 'LNG production GHG (t)'],
      ['before_loading', 'co2e', 'Before loading (kgCO2e/MMBtu)'],
      ['voyage', 'co2', 'Voyage CO₂ (t)'],
      ['voyage', 'ch4', 'Voyage CH4 (kg)'],
      ['voyage', 'n2o', 'Voyage N2O (kg)'],
      // Neither says where: a ship's may be of one voyage or of both.
      ['', 'co2e', 'Ship emissions (tCO2e)'],
      ['', '', 'Flared (t)'],
    ]);
  });

  it('leaves out totals, what stayed on board and what is no emission', () => {
    expect(
      proposed(
        ...['Total emissions (tCO2e)', 'All methane (kg)', 'LNG heel ballast (t)', 'Ballast water (t)'],
        ...['HFO ROB laden (t)', 'LNG loaded (t)', 'Volume (m3)', 'Sum (kgCO2e/MMBtu)', 'Energy burned laden (MMBtu)'],
        'Energy (MMBtu)',
      ),
    ).toEqual({ cargo: { energy: 'Energy (MMBtu)' }, sources: [['', '', '']] });
    expect(initialEmissions(table('Cargo :text'))).toMatchObject({ columns: {}, sources: [NEW_SOURCE] });
  });
});

describe('what a source can be', () => {
  it('is a fuel for a voyage only, and a gas everywhere', () => {
    expect(whatAt('laden')).toEqual({ fuels: MARINE_FUELS, gases: EMISSION_GASES });
    expect(whatAt('')).toEqual({ fuels: MARINE_FUELS, gases: EMISSION_GASES });
    expect(whatAt('before_loading')).toEqual({ fuels: [], gases: EMISSION_GASES });
  });

  it('comes from a column, or is typed, in a unit of its quantity', () => {
    const ids = (what: SourceForm['what']) => amountColumns(what, REGISTER).map((c) => c.id);
    expect(ids('hfo')).toEqual(['c3', 'c9', 'c10', 'c11', 'c12', 'c13', 'c14', 'c15', 'c16']);
    expect(ids('ch4')).toEqual(ids('hfo'));
    expect(ids('co2e')).toEqual(['c3', 'c4', 'c5', 'c8', 'c9', 'c10', 'c11', 'c12', 'c13', 'c14', 'c15', 'c16', 'c17']);
    expect(ids('')).toEqual(ids('co2e'));
    const codes = (what: SourceForm['what']) => amountUnits(what, UNITS).map((u) => u.code);
    expect(codes('mdo')).toEqual(['t', 'kg']);
    expect(codes('n2o')).toEqual(['t', 'kg', 'g/MMBtu']);
    // A typed CO₂ equivalent says that it is one.
    expect(codes('co2e')).toEqual(['tCO2e', 'kgCO2e', 'kgCO2e/MMBtu']);
  });

  it('loses a choice that its others do not go with', () => {
    const fuel: SourceForm = { ...NEW_SOURCE, place: 'laden', what: 'hfo', amount: 'c15' };
    expect(settled(fuel, REGISTER, UNITS)).toEqual(fuel);
    expect(settled({ ...fuel, place: 'production' }, REGISTER, UNITS)).toMatchObject({ what: '', amount: 'c15' });
    expect(settled({ ...fuel, amount: 'c8' }, REGISTER, UNITS)).toMatchObject({ what: 'hfo', amount: '' });
    const typed: SourceForm = { ...fuel, amount: TYPED, typed: '12', unit: 'tCO2e' };
    expect(settled(typed, REGISTER, UNITS)).toMatchObject({ amount: TYPED, typed: '12', unit: '' });
    expect(settled({ ...typed, what: 'co2e' }, REGISTER, UNITS).unit).toBe('tCO2e');
  });

  it('is asked for which energy it is, where it is for each unit of one and not of the ship', () => {
    const [upstream, , plant] = register.sources as [SourceForm, SourceForm, SourceForm];
    expect([upstream, plant].map((x) => isForEnergy(x, REGISTER, UNITS))).toEqual([true, false]);
    expect([upstream, plant].map((x) => asksEnergy(x, REGISTER, UNITS))).toEqual([true, false]);
    expect(asksEnergy({ ...upstream, place: '' }, REGISTER, UNITS)).toBe(true);
    expect(asksEnergy({ ...upstream, place: 'voyage' }, REGISTER, UNITS)).toBe(false);
    expect(asksEnergy({ ...plant, amount: TYPED, unit: 'kgCO2e/MMBtu' }, REGISTER, UNITS)).toBe(true);
  });

  it('has the data of all of them where they agree', () => {
    expect(commonData(READY.sources)).toBe('');
    expect(commonData(READY.sources.slice(0, 2))).toBe('secondary');
    expect(commonData(register.sources)).toBe('');
    expect(commonData([])).toBe('');
  });
});

describe('the columns of the cargo', () => {
  it('are offered by their quantity, and a shrinkage factor from numbers without a unit or in %', () => {
    const schema = table('A (MMBtu)', 'B (t)', 'C (MWh)', 'D', 'E (%)', 'F :text', 'G (m3)');
    expect(cargoColumns('energy', schema).map((c) => c.name)).toEqual(['A', 'C']);
    expect(cargoColumns('loaded', schema).map((c) => c.name)).toEqual(['A', 'C']);
    expect(cargoColumns('mass', schema).map((c) => c.name)).toEqual(['B']);
    expect(shrinkageColumns(schema).map((c) => c.name)).toEqual(['D', 'E']);
  });
});

describe('what the choices need', () => {
  const all = { loaded: true, transmission: true, liquefaction: true, factors: true, potentials: true };

  it('is the energy loaded and the shrinkage of the stages after one whose figure is for the energy that left it', () => {
    expect(emissionNeeds(READY, REGISTER, UNITS)).toEqual(all);
    const pipeline = change(READY, 0, { per: 'delivered' });
    expect(emissionNeeds(pipeline, REGISTER, UNITS)).toEqual({ ...all, transmission: false });
    const delivered = change(pipeline, 1, { per: 'delivered' });
    expect(emissionNeeds(delivered, REGISTER, UNITS)).toEqual({
      ...all,
      ...{ loaded: false, transmission: false, liquefaction: false },
    });
    const plant = change(delivered, 2, { amount: TYPED, typed: '5', unit: 'kgCO2e/MMBtu', per: 'leaving' });
    expect(emissionNeeds(plant, REGISTER, UNITS)).toEqual({ ...all, transmission: false, liquefaction: false });
  });

  it('is a table of factors for a fuel, and warming potentials for a fuel, methane or nitrous oxide', () => {
    const only = (x: Partial<SourceForm>) => {
      const needs = emissionNeeds({ ...READY, sources: [{ ...NEW_SOURCE, ...x }] }, REGISTER, UNITS);
      return [needs.factors, needs.potentials];
    };
    expect(only({ place: 'laden', what: 'hfo', amount: 'c15' })).toEqual([true, true]);
    expect(only({ place: 'laden', what: 'n2o', amount: 'c15' })).toEqual([false, true]);
    expect(only({ place: 'laden', what: 'co2', amount: 'c15' })).toEqual([false, false]);
    expect(only({ place: 'production', what: 'hfo', amount: 'c15' })).toEqual([false, false]);
  });
});

describe('the step', () => {
  it('asks for what is still to choose, in the order of the form', () => {
    const asked: string[] = [];
    const next = (f: EmissionForm): EmissionForm => {
      asked.push(String(step(f)));
      return f;
    };
    let f = next({ ...register, columns: {} });
    f = next({ ...f, columns: { energy: 'c2' } });
    f = next(change(f, 0, { per: 'leaving' }));
    f = { ...f, sources: f.sources.map((x) => ({ ...x, data: 'primary' as const })) };
    f = next(change(f, 1, { per: 'leaving' }));
    f = next(change(f, 3, { what: 'ch4', place: '' }));
    f = next(change(f, 3, { place: 'liquefaction', amount: '' }));
    f = next(change(f, 3, { amount: TYPED }));
    f = next(change(f, 3, { typed: '2.5' }));
    f = change(f, 3, { unit: 'g/MMBtu' });
    f = next(f);
    f = { ...f, sources: f.sources.slice(0, 3) };
    f = next({
      ...f,
      shrinkage: { transmission: { amount: '', typed: '' }, liquefaction: { amount: TYPED, typed: ' ' } },
    });
    f = next({ ...f, columns: { ...f.columns, loaded: 'c1' } });
    f = next({ ...f, shrinkage: { ...f.shrinkage, transmission: { amount: TYPED, typed: '1.02' } } });
    f = { ...f, shrinkage: { ...f.shrinkage, liquefaction: { amount: 'c7', typed: '' } } };
    f = next({
      ...f,
      sources: [...f.sources, { ...NEW_SOURCE, place: 'laden', what: 'mdo', amount: 'c15', data: 'primary' }],
    });
    f = next({ ...f, factors: 'imo-lca-2024' });
    f = next({ ...f, potentials: TYPED, typed: { ch4: '28', n2o: '' } });
    f = next({ ...f, potentials: 'ar6-100', outputs: [] });
    next({ ...f, sources: [] });
    expect(asked).toEqual([
      'Choose the column of the energy delivered.',
      'Choose for which energy source 1 is.',
      'Choose whether the data of source 1 are primary or secondary.',
      'Choose what was burned or emitted as source 4.',
      'Choose where source 4 was burned or emitted.',
      'Choose the column of source 4, or type its amount.',
      'Type the amount of source 4.',
      'Choose the unit of source 4.',
      'Choose for which energy source 4 is.',
      'Choose the column of the energy loaded, which a figure for the energy that left a stage needs.',
      'Give the shrinkage factor of the transmission: its column, or a number.',
      'Give the shrinkage factor of the liquefaction: its column, or a number.',
      'Choose the table of emission factors that the statement is to follow.',
      'Choose how much methane and nitrous oxide warm compared with CO₂.',
      'Type both warming potentials.',
      'Choose at least one value.',
      'Add a source: a fuel that the ship burned, or what a stage emitted.',
    ]);
  });

  it('records every choice, and no setting that they do not need', () => {
    const noted = change(change(READY, 0, { note: ' Inventory of 2025 ' }), 5, { slip: '7.9', co2: '2.74' });
    expect(step(noted)).toEqual({
      kind: 'cargo_emissions',
      delivered: { energy: 'c2', mass: 'c3' },
      loaded: 'c1',
      sources: [
        {
          ...{ place: 'production', gas: 'co2e', per: 'leaving', from: { column: 'c4' }, data: 'secondary' },
          note: 'Inventory of 2025',
        },
        { place: 'transmission', gas: 'co2e', per: 'leaving', from: { column: 'c5' }, data: 'secondary' },
        { place: 'liquefaction', gas: 'co2e', from: { column: 'c8' }, data: 'primary' },
        { place: 'liquefaction', gas: 'ch4_of_co2e', from: { column: 'c9' }, data: 'primary' },
        { place: 'ballast', fuel: 'lng_otto_slow', from: { column: 'c10' }, data: 'primary' },
        {
          ...{ place: 'ballast', fuel: 'lng_otto_medium', slip: 7.9, co2: 2.74, from: { column: 'c11' } },
          data: 'primary',
        },
        { place: 'ballast', fuel: 'mdo', from: { column: 'c12' }, data: 'primary' },
        { place: 'laden', fuel: 'lng_otto_slow', from: { column: 'c13' }, data: 'primary' },
        { place: 'laden', fuel: 'lng_otto_medium', from: { column: 'c14' }, data: 'primary' },
        { place: 'laden', fuel: 'mdo', from: { column: 'c15' }, data: 'primary' },
        { place: 'laden', gas: 'ch4', from: { column: 'c16' }, data: 'primary', blank: 'none' },
      ],
      shrinkage: { transmission: { column: 'c6' }, liquefaction: { column: 'c7' } },
      factors: 'eu-mrv-2023',
      potentials: { set: 'ar5-100' },
      // Methane is not listed: the CO₂ equivalents of the fields and the pipeline do not say how much they hold.
      columns: [
        { output: 'total_co2e', name: 'Emissions' },
        { output: 'total_intensity', name: 'Emissions per MMBtu' },
        { output: 'before_loading_intensity', name: 'Emissions before loading per MMBtu' },
        { output: 'shipping_intensity', name: 'Ship emissions per MMBtu' },
        { output: 'secondary_share', name: 'Share on secondary data' },
      ],
    });
    // A share that left unburned is of LNG alone, and an amount for every cargo has no empty cells.
    const ship = {
      ...READY,
      columns: { energy: 'c2' },
      sources: [
        { ...NEW_SOURCE, place: 'laden', what: 'hfo', amount: 'c15', data: 'primary', slip: '3' },
        { ...NEW_SOURCE, place: 'voyage', what: 'co2e', amount: TYPED, typed: '1.4', unit: 'kgCO2e/MMBtu' },
      ].map((x, i) => (i === 0 ? x : { ...x, data: 'secondary', blank: true, per: 'leaving' })) as SourceForm[],
      outputs: ['total_co2e'] as const,
      names: { total_co2e: 'Ship total' },
      potentials: TYPED,
      typed: { ch4: ' 29.8', n2o: '273' },
    } satisfies EmissionForm;
    expect(step(ship)).toEqual({
      kind: 'cargo_emissions',
      delivered: { energy: 'c2' },
      sources: [
        { place: 'laden', fuel: 'hfo', from: { column: 'c15' }, data: 'primary' },
        {
          ...{ place: 'voyage', gas: 'co2e', per: 'delivered', from: { value: 1.4, unit: 'kgCO2e/MMBtu' } },
          data: 'secondary',
        },
      ],
      factors: 'eu-mrv-2023',
      potentials: { ch4: 29.8, n2o: 273 },
      columns: [{ output: 'total_co2e', name: 'Ship total' }],
    });
    // Typed words go to the engine, which says what is wrong with them.
    const typed = step(change(ship, 1, { typed: 'about 1' }));
    expect(typed).toMatchObject({ sources: [{}, { from: { value: 'about 1' } }] });
  });

  it('lists the values that the choices leave to calculate, and names their columns apart from the table’s', () => {
    expect(calculable(READY, REGISTER, UNITS)).toEqual([
      ...['total_co2e', 'total_intensity', 'before_loading_co2e', 'before_loading_intensity', 'shipping_co2e'],
      ...['shipping_intensity', 'production_co2e', 'transmission_co2e', 'liquefaction_co2e', 'ballast_co2e'],
      ...['laden_co2e', 'shipping_co2', 'shipping_ch4', 'shipping_n2o', 'secondary_share'],
    ]);
    const held = change(change(READY, 0, { amount: '' }), 1, { what: 'ch4', amount: 'c9' });
    expect(calculable({ ...held, sources: held.sources.slice(1) }, REGISTER, UNITS)).toContain('ch4_share');
    const names = EMISSION_OUTPUTS.map((o) => emissionColumnName(o, REGISTER));
    expect(new Set(names).size).toBe(EMISSION_OUTPUTS.length);
    const taken = table('Ship CO2 (t)', 'Emissions (tCO2e)');
    expect(emissionColumnName('shipping_co2', taken)).toBe('Calculated ship CO2');
    expect(emissionColumnName('total_co2e', taken)).toBe('Calculated emissions');
  });

  it('has a text for every place, gas and value', () => {
    expect(Object.keys(PLACE_LABELS)).toEqual([...EMISSION_PLACES]);
    expect(Object.keys(GAS_LABELS)).toEqual([...EMISSION_GASES]);
    expect(Object.keys(EMISSION_OUTPUT_LABELS)).toEqual([...EMISSION_OUTPUTS]);
  });
});

describe('the notes', () => {
  const summary: EmissionSummary = {
    rows: 14,
    calculated: 14,
    gaps: [],
    total: { co2e: 540_123.456_789, energy: 51_654_321.123, intensity: 10.456_789_1, secondary: 33.333_333_3 },
    lowest: { row: 3, intensity: 9.876_54 },
    highest: { row: 7, intensity: 11.000_01 },
    blanks: 0,
    gained: null,
  };
  const notes = (s: Partial<EmissionSummary>, f = READY) => emissionNotes({ ...summary, ...s }, f, REGISTER);

  it('say what the cargoes come to, to the digits that are known', () => {
    expect(notes({})).toEqual([
      'Values for 14 of 14 cargoes.',
      'In all, 540,123.5 t of CO₂ equivalent for 51,654,321 MMBtu delivered: 10.46 kg for each MMBtu.',
      'From 9.877 kg for each MMBtu in row 4 to 11 kg in row 8.',
      '33.33 % of it rests on secondary data.',
    ]);
    const one = { rows: 1, calculated: 1, lowest: { row: 0, intensity: 10 }, highest: { row: 0, intensity: 10 } };
    expect(notes(one).filter((n) => n.startsWith('From'))).toEqual([]);
    expect(notes({ calculated: 0, total: null, lowest: null, highest: null })).toEqual(['Values for 0 of 14 cargoes.']);
    const none = { co2e: null, energy: null, intensity: null, secondary: null };
    expect(notes({ total: none, lowest: null, highest: null })).toHaveLength(1);
  });

  it('say which cargoes lack a value and why, and what may help', () => {
    const gaps: EmissionGap[] = [
      { reason: 'missing', rows: 2, first: { row: 3, column: 'Main engine gas laden' } },
      { reason: 'impossible', rows: 1, first: { row: 5, column: 'Plant shrinkage', value: 0.9164 } },
    ];
    expect(notes({ calculated: 11, gaps }).slice(0, 3)).toEqual([
      'Values for 11 of 14 cargoes.',
      '2 cargoes lack a value because a cell is empty or cannot be read: the first is in row 4, Main engine gas laden. If an empty cell there means that there was none, say so at source 8.',
      '1 cargo lacks a value because a cell holds one that cannot be: the first is 0.9164 in row 6, Plant shrinkage.',
    ]);
    // Of the mast it is said already, and the energy delivered is no source.
    for (const column of ['Mast venting laden', 'Energy delivered']) {
      const [, note] = notes({ gaps: [{ reason: 'missing', rows: 1, first: { row: 0, column } }] });
      expect(note).toBe(
        `1 cargo lacks a value because a cell is empty or cannot be read: the first is in row 1, ${column}.`,
      );
    }
  });

  it('say what was read as none, what looks exchanged, and a column that counts twice', () => {
    const gained = { rows: 1, first: { row: 7, loaded: 3_677_729, delivered: 3_783_050 } };
    expect(notes({ blanks: 5, gained }).slice(1, 3)).toEqual([
      '5 empty cells are read as none.',
      '1 cargo delivered more energy than was loaded, which no voyage does: the first is row 8, with 3,783,050 MMBtu of 3,677,729.',
    ]);
    expect(notes({}, change(READY, 9, { amount: 'c12' }))[0]).toBe(
      'Sources 7 and 10 read the same column, so it counts twice.',
    );
  });
});
