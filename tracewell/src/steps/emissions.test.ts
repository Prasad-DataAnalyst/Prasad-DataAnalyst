import {
  EMISSION_OUTPUTS,
  MARINE_FUELS,
  detection,
  emissionCalculates,
  emissionOutputUnit,
  textOf,
  type CellValue,
  type ColumnSchema,
  type EmissionOutput,
  type EmissionSource,
  type EmissionSummary,
  type LogicalType,
  type Step,
  type StepInput,
} from '@tw/model';
import { Overlay, RowSet, TableBuilder, type Dataset } from '@tw/table';
import { getUnit } from '@tw/units';
import { describe, expect, it } from 'vitest';
import {
  buildOutputView,
  buildWorkingView,
  describeStep,
  emissionColumns,
  emissionsOf,
  mapEmissionColumns,
  previewStep,
  validateStep,
  type EmissionStep,
  type StepState,
} from './index';

type Cell = string | number | null;

/** Rows of number columns whose IDs and names are the keys given, each with its unit; text where the unit is 'text'. */
function table(columns: Record<string, string | null>, rows: Cell[][]): Dataset {
  const det = <T>(v: T) => detection(v, 'high', 'test', 'test fixture');
  const typeOf = (unit: string | null): LogicalType => (unit === 'text' ? 'string' : 'number');
  const schemas = Object.entries(columns).map(([name, given], i): ColumnSchema => {
    const unit = given === 'text' ? null : given;
    return {
      id: name,
      name,
      sourceHeader: [name],
      sourceIndex: i,
      type: det(typeOf(given)),
      role: det('measure'),
      unit: det<string | null>(unit),
      quantity: getUnit(unit ?? '')?.quantity ?? null,
      nullMarkers: det<string[]>([]),
    };
  });
  const b = new TableBuilder(schemas.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach((cells, r) =>
    b.pushRow(
      r + 2,
      cells.map((value: CellValue) => ({ ok: true as const, value })),
    ),
  );
  return b.finish({
    datasetId: 'd1',
    name: 'cargoes',
    source: { fileId: 'd'.repeat(64), fileName: 'cargoes.csv', format: 'csv' },
    columns: schemas,
    crs: null,
    geometryColumn: null,
    partial: false,
  });
}

const state = (ds: Dataset, over: Partial<StepState> = {}): StepState => ({
  overlay: new Overlay(),
  excluded: new RowSet(ds.rowCount),
  steps: [],
  ...over,
});

type Settings = Omit<EmissionStep, 'kind' | 'columns'>;

/** A step of these settings with every value it calculates, each named by what it is. */
function whole(settings: Settings): EmissionStep {
  const outputs = EMISSION_OUTPUTS.filter((o) => emissionCalculates(o, settings));
  return { kind: 'cargo_emissions', ...settings, columns: outputs.map((output) => ({ output, name: `= ${output}` })) };
}

/** What each output holds, row by row, with a step of these settings applied. */
function calculated(ds: Dataset, settings: Settings, st = state(ds)): Partial<Record<EmissionOutput, CellValue[]>> {
  const step = whole(settings);
  const view = buildWorkingView(ds, { ...st, steps: [...st.steps, { ...step, id: 's9', seq: 9 }] });
  return Object.fromEntries(
    step.columns.map(({ output, name }) => {
      const id = (view.schema.columns.find((c) => c.name === name) as ColumnSchema).id;
      return [output, [...view.rows()].map((r) => view.value(r, id))];
    }),
  );
}

const found = (ds: Dataset, settings: Settings, st = state(ds)): EmissionSummary =>
  emissionsOf(ds, st, whole(settings));

function refusal(ds: Dataset, step: StepInput): string {
  const p = previewStep(ds, state(ds), step);
  return p.ok ? 'accepted' : `${p.error?.message ?? ''} ${p.error?.fix ?? ''}`;
}

/** Each number close to the one expected, to about twelve digits. */
function close(values: CellValue[] | undefined, expected: (number | null)[]): void {
  expect(values).toHaveLength(expected.length);
  expected.forEach((x, i) => {
    const v = (values as CellValue[])[i];
    if (x === null) expect(v, `row ${i + 1}`).toBeNull();
    else expect(Math.abs((v as number) - x), `row ${i + 1}: ${String(v)}`).toBeLessThanOrEqual(1e-12 * Math.abs(x));
  });
}

const AR5 = { set: 'ar5-100' } as const;
const secondary = { data: 'secondary' } as const;
const primary = { data: 'primary' } as const;

/**
 * The value chain of the SGE methodology for LNG cargoes (2021), sections 2.6 and 10.4: four stages
 * that emit 12, 2, 12.5 and 2 kg, of which the cargo carries 20.04 kg, 10.02 kg for each of the
 * 2.0 MMBtu delivered.
 */
const chain = table(
  {
    delivered: 'MMBtu',
    loaded: 'MMBtu',
    production: 'kgCO2e/MMBtu',
    transmission: 'kgCO2e/MMBtu',
    plant: 'kgCO2e/MMBtu',
    shrink: null,
    shipping: 'kgCO2e',
  },
  [[2, 2.2, 12 / 6, 2 / 2.8, 12.5 / 2.5, 3 / 2.8, 2]],
);
const CHAIN: Settings = {
  delivered: { energy: 'delivered' },
  loaded: 'loaded',
  sources: [
    { place: 'production', gas: 'co2e', from: { column: 'production' }, per: 'leaving', ...secondary },
    { place: 'transmission', gas: 'co2e', from: { column: 'transmission' }, per: 'leaving', ...secondary },
    { place: 'liquefaction', gas: 'co2e', from: { column: 'plant' }, per: 'leaving', ...primary },
    { place: 'voyage', gas: 'co2e', from: { column: 'shipping' }, ...primary },
  ],
  shrinkage: { transmission: { column: 'shrink' }, liquefaction: { value: 2.8 / 2.5 } },
};

describe('the emissions of a chain of stages', () => {
  it('carry the figure of each stage to the cargo by the energy the later stages used up', () => {
    const v = calculated(chain, CHAIN);
    close(v.total_co2e, [0.02004]);
    close(v.total_intensity, [10.02]);
    // The scaled intensities of the methodology: 2.64 + 0.88 + 5.50 + 1.00.
    close(v.production_co2e, [0.00528]);
    close(v.transmission_co2e, [0.00176]);
    close(v.liquefaction_co2e, [0.011]);
    close(v.shipping_co2e, [0.002]);
    close(v.before_loading_co2e, [0.01804]);
    close(v.before_loading_intensity, [9.02]);
    close(v.shipping_intensity, [1]);
    // Production and transmission rest on secondary data: 7.04 of 20.04 kg.
    close(v.secondary_share, [(7.04 * 100) / 20.04]);
  });

  it('are not the sum of the intensities, which the methodology shows to be too low', () => {
    const sum = 12 / 6 + 2 / 2.8 + 12.5 / 2.5 + 2 / 2;
    expect(sum).toBeCloseTo(8.71, 2);
    expect((calculated(chain, CHAIN).total_intensity as number[])[0]).toBeGreaterThan(sum + 1.3);
  });

  it('take one figure for everything before the loading, for the energy loaded or the energy delivered', () => {
    const one = (per: 'leaving' | 'delivered', value: number): Settings => ({
      delivered: { energy: 'delivered' },
      loaded: 'loaded',
      sources: [
        { place: 'before_loading', gas: 'co2e', from: { value, unit: 'kgCO2e/MMBtu' }, per, ...secondary },
        { place: 'voyage', gas: 'co2e', from: { column: 'shipping' }, ...primary },
      ],
    });
    // 8.2 kg for each of the 2.2 MMBtu loaded, or 9.02 for each of the 2.0 delivered.
    close(calculated(chain, one('leaving', 8.2)).total_intensity, [10.02]);
    close(calculated(chain, one('delivered', 9.02)).total_intensity, [10.02]);
    close(calculated(chain, one('delivered', 9.02)).before_loading_co2e, [0.01804]);
    expect(calculated(chain, one('leaving', 8.2)).production_co2e).toBeUndefined();
  });
});

/** Three cargoes of a ship with slow-speed Otto engines: fuels of both voyages in tonnes. */
const voyages = table(
  {
    energy: 'MMBtu',
    lng: 't',
    'oil empty': 't',
    'gas empty': 't',
    'gas laden': 't',
    generators: 't',
    vented: 'kg',
    upstream: 'tCO2e',
  },
  [
    [3_500_000, 67_500, 250, 900, 1500, 200, 1200, 30_000],
    [3_400_000, 65_600, null, 1000, 1450, 210, null, 29_000],
    [3_450_000, 66_500, 0, 950, null, 190, 0, 29_500],
  ],
);
const VOYAGES: Settings = {
  delivered: { energy: 'energy', mass: 'lng' },
  sources: [
    { place: 'before_loading', gas: 'co2e', from: { column: 'upstream' }, ...secondary },
    { place: 'ballast', fuel: 'hfo', from: { column: 'oil empty' }, blank: 'none', ...primary },
    { place: 'ballast', fuel: 'lng_otto_slow', from: { column: 'gas empty' }, ...primary },
    { place: 'laden', fuel: 'lng_otto_slow', from: { column: 'gas laden' }, ...primary },
    { place: 'laden', fuel: 'lng_otto_medium', from: { column: 'generators' }, slip: 7.9, co2: 2.74, ...primary },
    { place: 'laden', gas: 'ch4', from: { column: 'vented' }, blank: 'none', ...primary },
  ],
  factors: 'eu-mrv-2023',
  potentials: AR5,
};

describe('the emissions of a voyage', () => {
  // By hand for the first cargo, in tonnes: 250 t of heavy fuel oil give 778.5 CO₂, 0.0125 CH₄ and
  // 0.045 N₂O; 900 t of LNG with 1.7 % unburned 2,432.925 CO₂, 15.3 CH₄ and 0.097317 N₂O; 1,500 t
  // 4,054.875, 25.5 and 0.162195; 200 t with 7.9 % unburned and 2.74 t of CO₂ for each tonne that
  // burns 504.708, 15.8 and 0.020262; and 1.2 t of methane is vented.
  const co2 = 778.5 + 2432.925 + 4054.875 + 504.708;
  const ch4 = 0.0125 + 15.3 + 25.5 + 15.8 + 1.2;
  const n2o = 0.045 + 0.097317 + 0.162195 + 0.020262;

  it('are those of each fuel by its factors, with the share and the factor measured on the ship', () => {
    const v = calculated(voyages, VOYAGES);
    close(v.shipping_co2, [co2, 989 * 2.75 * 0 + 983 * 2.75 + 1425.35 * 2.75 + 193.41 * 2.74, null]);
    close([(v.shipping_ch4 as number[])[0] as number], [ch4]);
    close([(v.shipping_n2o as number[])[0] as number], [n2o]);
    const warmed = co2 + ch4 * 28 + n2o * 265;
    close([(v.shipping_co2e as number[])[0] as number], [warmed]);
    close([(v.ballast_co2e as number[])[0] as number], [778.5 + 2432.925 + 15.3125 * 28 + 0.142317 * 265]);
    close([(v.total_co2e as number[])[0] as number], [30_000 + warmed]);
    close([(v.total_intensity as number[])[0] as number], [(30_000 + warmed) / 3500]);
    // Methane is that of the ship only where the figure before the loading does not hold any.
    expect(v.total_ch4).toBeUndefined();
  });

  it('say what an empty cell means: none, or nothing known', () => {
    const v = calculated(voyages, VOYAGES);
    // No gas figure of the laden voyage in the third row: the ballast voyage is still known.
    expect((v.laden_co2e as CellValue[])[2]).toBeNull();
    expect((v.total_co2e as CellValue[])[2]).toBeNull();
    expect((v.secondary_share as CellValue[])[2]).toBeNull();
    close([(v.ballast_co2e as number[])[2] as number], [950 * (0.983 * (2.75 + 0.00011 * 265) + 0.017 * 28)]);
    expect((v.before_loading_co2e as CellValue[])[2]).toBe(29_500);
    expect(found(voyages, VOYAGES)).toMatchObject({
      rows: 3,
      calculated: 2,
      gaps: [{ reason: 'missing', rows: 1, first: { row: 2, column: 'gas laden' } }],
      blanks: 2,
      gained: null,
    });
  });

  it('lack only what needs the cell that is missing', () => {
    // Methane that was not measured leaves the CO₂ known; of a CO₂ equivalent, the methane that it holds
    // is a part, so the total does not wait for it.
    const open = table({ energy: 'MMBtu', plant: 'tCO2e', held: 't', co2: 't', ch4: 't', n2o: 't' }, [
      [1000, 50, null, 7, null, 0.5],
      [1000, 50, 0.25, 7, 0.125, null],
      [1000, null, 0.25, null, 0.125, 0.5],
    ]);
    const s: Settings = {
      delivered: { energy: 'energy' },
      sources: [
        { place: 'liquefaction', gas: 'co2e', from: { column: 'plant' }, ...primary },
        { place: 'liquefaction', gas: 'ch4_of_co2e', from: { column: 'held' }, ...primary },
        { place: 'voyage', gas: 'co2', from: { column: 'co2' }, ...primary },
        { place: 'voyage', gas: 'ch4', from: { column: 'ch4' }, ...primary },
        { place: 'voyage', gas: 'n2o', from: { column: 'n2o' }, ...primary },
      ],
      potentials: { ch4: 28, n2o: 265 },
    };
    const v = calculated(open, s);
    expect(v.shipping_co2).toEqual([7, 7, null]);
    expect(v.shipping_ch4).toEqual([null, 0.125, 0.125]);
    expect(v.shipping_n2o).toEqual([0.5, null, 0.5]);
    expect(v.total_ch4).toEqual([null, 0.375, 0.375]);
    expect(v.shipping_co2e).toEqual([null, null, null]);
    expect(v.before_loading_co2e).toEqual([50, 50, null]);
    const held: Settings = { ...s, sources: s.sources.slice(0, 2) };
    const { potentials: _none, ...chain } = held;
    expect(calculated(open, chain)).toMatchObject({
      total_co2e: [50, 50, null],
      total_ch4: [null, 0.25, 0.25],
      total_intensity: [50, 50, null],
    });
    // A cargo counts as calculated only with every value that the settings call for.
    expect(found(open, chain)).toMatchObject({ rows: 3, calculated: 1, total: { co2e: 50 } });
  });

  it('of a measured round trip come to the published figures with the warming potentials it takes', () => {
    // Balcombe and others (2022): 4,600 t of CO₂ and 68.1 t of CH₄ for 67,500 t of LNG delivered come
    // to 7,050 t of CO₂ equivalent over 100 years (36) and 10,500 t over 20 (87), 104 and 156 g/kg.
    const trip = table({ energy: 'MMBtu', lng: 't', co2: 't', ch4: 't' }, [[3_500_000, 67_500, 4600, 68.1]]);
    const of = (ch4: number): Settings => ({
      delivered: { energy: 'energy', mass: 'lng' },
      sources: [
        { place: 'voyage', gas: 'co2', from: { column: 'co2' }, ...primary },
        { place: 'voyage', gas: 'ch4', from: { column: 'ch4' }, ...primary },
      ],
      potentials: { ch4, n2o: 265 },
    });
    const [century, decades] = [calculated(trip, of(36)), calculated(trip, of(87))];
    close(century.total_co2e, [7051.6]);
    close(decades.total_co2e, [10_524.7]);
    expect((7051.6 * 1000) / 67_500).toBeCloseTo(104, 0);
    expect((10_524.7 * 1000) / 67_500).toBeCloseTo(156, 0);
    close(century.ch4_share, [6810 / 67_500]);
    close(century.ch4_intensity, [68_100 / 3_500_000]);
    close(century.shipping_co2, [4600]);
    // Both voyages are one figure, and nothing says how much nitrous oxide there was.
    for (const output of ['ballast_co2e', 'laden_co2e', 'before_loading_co2e', 'shipping_n2o'] as const) {
      expect(century[output], output).toBeUndefined();
    }
  });

  it('follow the table of factors and the potentials that are chosen', () => {
    const of = (factors: Settings['factors'], potentials: Settings['potentials']): Settings => ({
      delivered: { energy: 'energy' },
      sources: [{ place: 'laden', fuel: 'lng_otto_medium', from: { value: 1000, unit: 't' }, ...primary }],
      ...(factors === undefined ? {} : { factors }),
      ...(potentials === undefined ? {} : { potentials }),
    });
    const first = (s: Settings) => (calculated(voyages, s).total_co2e as number[])[0] as number;
    close([first(of('eu-mrv-2023', AR5))], [969 * (2.75 + 0.00011 * 265) + 31 * 28]);
    close([first(of('imo-lca-2024', AR5))], [965 * (2.75 + 0.00011 * 265) + 35 * 28]);
    close([first(of('imo-lca-2024', { set: 'ar5-20' }))], [965 * (2.75 + 0.00011 * 264) + 35 * 84]);
    close([first(of('imo-lca-2024', { ch4: 82, n2o: 270 }))], [965 * (2.75 + 0.00011 * 270) + 35 * 82]);
  });
});

describe('methane', () => {
  const plant = table({ energy: 'MMBtu', plant: 'tCO2e', 'of it methane': 't', ship: 't', slipped: 't' }, [
    [3_500_000, 25_000, 40, 8000, 50],
  ]);
  const sources: EmissionSource[] = [
    { place: 'liquefaction', gas: 'co2e', from: { column: 'plant' }, ...primary },
    { place: 'laden', gas: 'co2', from: { column: 'ship' }, ...primary },
    { place: 'laden', gas: 'ch4', from: { column: 'slipped' }, ...primary },
  ];
  const settings = (over: EmissionSource[]): Settings => ({
    delivered: { energy: 'energy' },
    sources: over,
    potentials: AR5,
  });

  it('that a CO₂ equivalent already holds counts as methane and is not added again', () => {
    const held: EmissionSource = {
      place: 'liquefaction',
      gas: 'ch4_of_co2e',
      from: { column: 'of it methane' },
      ...primary,
    };
    const v = calculated(plant, settings([...sources, held]));
    close(v.total_co2e, [25_000 + 8000 + 50 * 28]);
    close(v.total_ch4, [90]);
    close(v.ch4_intensity, [90_000 / 3_500_000]);
    close(v.shipping_ch4, [50]);
    expect(v.ch4_share).toBeUndefined();
  });

  it('is not given where a CO₂ equivalent leaves open how much of it is methane', () => {
    const v = calculated(plant, settings(sources));
    expect([v.total_ch4, v.ch4_intensity]).toEqual([undefined, undefined]);
    close(v.shipping_ch4, [50]);
    close(v.shipping_co2, [8000]);
  });
});

describe('the units of an emissions step', () => {
  it('are those of its columns, taken to tonnes and to MMBtu', () => {
    const mixed = table(
      {
        energy: 'MWh',
        loaded: 'TJ',
        oil: 'kg',
        gas: 'lb',
        plant: 'gCO2e/MJ',
        pipe: 'g/kWh',
        factor: '%',
        n2o: 'kg',
      },
      [[1_000_000, 3700, 250_000, 2_000_000, 5, 1.8, 108, 20]],
    );
    const v = calculated(mixed, {
      delivered: { energy: 'energy' },
      loaded: 'loaded',
      sources: [
        { place: 'voyage', fuel: 'mdo', from: { column: 'oil' }, ...primary },
        { place: 'voyage', fuel: 'lng_boiler', from: { column: 'gas' }, ...primary },
        { place: 'liquefaction', gas: 'co2e', from: { column: 'plant' }, per: 'leaving', ...primary },
        { place: 'transmission', gas: 'ch4', from: { column: 'pipe' }, per: 'leaving', ...primary },
        { place: 'voyage', gas: 'n2o', from: { column: 'n2o' }, ...primary },
      ],
      shrinkage: { liquefaction: { column: 'factor' } },
      factors: 'eu-mrv-2023',
      potentials: AR5,
    });
    const mmbtu = (joules: number) => joules / 1055.05585262e6;
    const lng = (2_000_000 * 0.45359237) / 1000;
    // 5 g for each of 3,700 TJ is 18,500 t; 1.8 g for each kWh of 3,700 TJ × 1.08 is 1,998 t.
    const oil = 250 * (3.206 + 0.00005 * 28 + 0.00018 * 265);
    const shipping = oil + lng * (2.75 + 0.00011 * 265) + 0.02 * 265;
    const closer = (x: number | undefined, to: number) => expect(Math.abs((x as number) / to - 1)).toBeLessThan(1e-12);
    closer((v.liquefaction_co2e as number[])[0], 18_500);
    closer((v.transmission_co2e as number[])[0], 1998 * 28);
    closer((v.shipping_co2e as number[])[0], shipping);
    closer((v.total_intensity as number[])[0], ((18_500 + 1998 * 28 + shipping) * 1000) / mmbtu(3.6e15));
  });

  it('are each a unit of the registry', () => {
    for (const output of EMISSION_OUTPUTS) expect(getUnit(emissionOutputUnit(output)), output).toBeDefined();
    const units = new Set(EMISSION_OUTPUTS.map(emissionOutputUnit));
    expect([...units].sort()).toEqual(['%', 'kg/MMBtu', 'kgCO2e/MMBtu', 't', 'tCO2e']);
  });
});

describe('what the cargoes of a step come to', () => {
  const cargoes = table({ energy: 'MMBtu', loaded: 'MMBtu', stage: 'kgCO2e/MMBtu', ship: 'tCO2e' }, [
    [3_000_000, 3_200_000, 6, 7000],
    [3_500_000, 3_400_000, 5, 8000],
    [null, 3_400_000, 5, 8000],
    [2_500_000, 2_600_000, -5, 8000],
    [2_500_000, 2_600_000, 8, 8000],
    [0, 2_600_000, 8, 8000],
  ]);
  const settings: Settings = {
    delivered: { energy: 'energy' },
    loaded: 'loaded',
    sources: [
      { place: 'before_loading', gas: 'co2e', from: { column: 'stage' }, per: 'leaving', ...secondary },
      { place: 'voyage', gas: 'co2e', from: { column: 'ship' }, ...primary },
    ],
  };

  it('is their sum, for each MMBtu of all of them, and the share on secondary data', () => {
    const upstream = (6 * 3_200_000 + 5 * 3_400_000 + 8 * 2_600_000) / 1000;
    const s = found(cargoes, settings);
    expect(s).toEqual({
      rows: 6,
      calculated: 3,
      gaps: [
        { reason: 'missing', rows: 1, first: { row: 2, column: 'energy' } },
        { reason: 'impossible', rows: 2, first: { row: 3, column: 'stage', value: -5 } },
      ],
      total: {
        co2e: upstream + 23_000,
        energy: 9_000_000,
        intensity: ((upstream + 23_000) * 1000) / 9_000_000,
        secondary: (upstream * 100) / (upstream + 23_000),
      },
      lowest: { row: 1, intensity: 25_000_000 / 3_500_000 },
      highest: { row: 4, intensity: 28_800_000 / 2_500_000 },
      blanks: 0,
      // The second delivered more than was loaded.
      gained: { rows: 1, first: { row: 1, loaded: 3_400_000, delivered: 3_500_000 } },
    });
  });

  it('leaves out excluded rows', () => {
    const excluded = new RowSet(cargoes.rowCount);
    for (const r of [1, 2, 3, 5]) excluded.add(r);
    expect(found(cargoes, settings, state(cargoes, { excluded }))).toMatchObject({
      rows: 2,
      calculated: 2,
      gaps: [],
      gained: null,
    });
  });

  it('has no share of secondary data where nothing was emitted', () => {
    const none = table({ energy: 'MMBtu', ship: 't' }, [[1000, 0]]);
    const s: Settings = {
      delivered: { energy: 'energy' },
      sources: [{ place: 'voyage', gas: 'co2', from: { column: 'ship' }, ...secondary }],
    };
    expect(found(none, s)).toMatchObject({ calculated: 1, total: { co2e: 0, intensity: 0, secondary: null } });
    expect(calculated(none, s).secondary_share).toEqual([null]);
  });

  it('is not known past the largest number, which names the energy delivered', () => {
    const huge = table({ energy: 'MMBtu', ship: 't' }, [
      [1e-300, 1e10],
      [1000, 1],
    ]);
    const s: Settings = {
      delivered: { energy: 'energy' },
      sources: [{ place: 'voyage', gas: 'co2', from: { column: 'ship' }, ...primary }],
    };
    expect(found(huge, s)).toMatchObject({
      calculated: 1,
      gaps: [{ reason: 'impossible', rows: 1, first: { row: 0, column: 'energy', value: 1e-300 } }],
    });
    expect(calculated(huge, s).total_co2e).toEqual([1e10, 1]);
    expect(calculated(huge, s).total_intensity).toEqual([null, 1]);
  });

  it('is not known where only its methane is past the largest number', () => {
    const t = table({ energy: 'MMBtu', mass: 't', methane: 't' }, [
      [2e6, 4e4, 1e305],
      [2e6, 4e4, 20],
      [1e-4, 4e4, 1e302],
      [2e6, 1e-8, 1e300],
    ]);
    const s: Settings = {
      delivered: { energy: 'energy', mass: 'mass' },
      sources: [
        { place: 'liquefaction', gas: 'co2e', from: { value: 11_000, unit: 'tCO2e' }, ...primary },
        { place: 'liquefaction', gas: 'ch4_of_co2e', from: { column: 'methane' }, ...primary },
      ],
    };
    // The CO₂ equivalent holds the methane already, so the total is known in every row.
    expect(calculated(t, s).total_co2e).toEqual([11_000, 11_000, 11_000, 11_000]);
    const values = calculated(t, s);
    expect(values.ch4_intensity).toEqual([5e301, 0.01, null, 5e296]);
    expect(values.ch4_share).toEqual([2.5e302, 0.05, 2.5e299, null]);
    expect(found(t, s)).toMatchObject({
      calculated: 2,
      gaps: [{ reason: 'impossible', rows: 2, first: { row: 2, column: 'energy', value: 1e-4 } }],
    });
  });
});

describe('the columns of an emissions step', () => {
  const everything: Settings = {
    delivered: { energy: 'c1', mass: 'c2' },
    loaded: 'c3',
    sources: [
      { place: 'production', gas: 'co2e', from: { column: 'c6' }, per: 'leaving', ...secondary },
      { place: 'transmission', gas: 'co2e', from: { value: 1, unit: 'kgCO2e/MMBtu' }, per: 'leaving', ...secondary },
      { place: 'laden', fuel: 'hfo', from: { column: 'c7' }, blank: 'none', note: 'Noon reports', ...primary },
    ],
    shrinkage: { transmission: { column: 'c4' }, liquefaction: { column: 'c5' } },
    factors: 'imo-lca-2024',
    potentials: AR5,
  };

  it('are read the energy delivered first, and each is taken to another by the same settings', () => {
    const step = whole(everything);
    expect(emissionColumns(step)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    const mapped = mapEmissionColumns(step, (c) => `${c}~a`);
    expect(emissionColumns(mapped)).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'].map((c) => `${c}~a`));
    expect(mapEmissionColumns(mapped, (c) => c.replace('~a', ''))).toEqual(step);
    const bare: EmissionStep = {
      kind: 'cargo_emissions',
      delivered: { energy: 'c1' },
      sources: [{ place: 'voyage', gas: 'co2', from: { value: 1, unit: 't' }, ...primary }],
      columns: [],
    };
    expect(emissionColumns(bare)).toEqual(['c1']);
    expect(mapEmissionColumns(bare, (c) => c)).toEqual(bare);
  });

  it('come after the last column it reads, and are made from the energy delivered', () => {
    const step: Step = {
      ...whole(CHAIN),
      columns: [
        { output: 'total_intensity', name: ' Emissions (kg/MMBtu) ' },
        { output: 'total_co2e', name: 'Emissions' },
      ],
      id: 's1',
      seq: 4,
    };
    const { schema } = buildWorkingView(chain, state(chain, { steps: [step] }));
    expect(schema.columns.map((c) => c.id)).toEqual([
      'delivered',
      'loaded',
      'production',
      'transmission',
      'plant',
      'shrink',
      'shipping',
      'delivered~emissions_Emissions__kg_MMBtu_',
      'delivered~emissions_Emissions',
    ]);
    expect(schema.columns[7]).toMatchObject({
      name: 'Emissions (kg/MMBtu)',
      unit: { value: 'kgCO2e/MMBtu', source: 'user' },
      quantity: 'co2e_per_energy',
      derivedFrom: { column: 'delivered', step: 's1' },
    });
    expect(schema.columns[8]).toMatchObject({ unit: { value: 'tCO2e' }, quantity: 'mass_co2e' });
  });

  it('are worked out before every filter, which may read them', () => {
    const step: Step = { ...whole(VOYAGES), id: 's2', seq: 5 };
    const total = `energy~emissions_${'= total_co2e'.replace(/[^A-Za-z0-9_]/g, '_')}`;
    const steps: Step[] = [
      { kind: 'filter', predicate: { column: 'energy', op: 'ge', value: 3_450_000 }, id: 's1', seq: 4 },
      step,
      { kind: 'filter', predicate: { column: total, op: 'not_null' }, id: 's3', seq: 6 },
    ];
    expect([...buildOutputView(voyages, state(voyages, { steps })).rows()]).toEqual([0]);
  });

  it('are previewed with the energy delivered beside the first one', () => {
    const p = previewStep(chain, state(chain), {
      ...whole(CHAIN),
      columns: [{ output: 'total_intensity', name: 'Intensity' }],
    });
    expect(p).toMatchObject({ ok: true, resultingRows: 1, emissions: { rows: 1, calculated: 1 } });
    expect(p.sample).toHaveLength(1);
    expect(p.sample[0]).toMatchObject({ rowId: 0, before: 2 });
    close([p.sample[0]?.after as number], [10.02]);
  });
});

describe('an emissions step in plain language', () => {
  const text = (ds: Dataset, s: EmissionStep) => describeStep(s, ds.schema).text;

  it('says what is counted, from which column, and by which factors and potentials', () => {
    expect(
      text(chain, { ...whole(CHAIN), columns: [{ output: 'total_co2e', name: ' Emissions ' }] }).replace(
        /\d\.\d{10,}/g,
        (x) => Number(x).toFixed(4),
      ),
    ).toBe(
      'Calculate Emissions for the cargo in each row, by the energy delivered in delivered: ' +
        'production and gathering: CO₂ equivalent in production for the energy that left it, secondary data; ' +
        'transmission: CO₂ equivalent in transmission for the energy that left it, secondary data; ' +
        'liquefaction, storage and loading: CO₂ equivalent in plant for the energy that left it; ' +
        'both voyages: CO₂ equivalent in shipping; ' +
        'the shrinkage factor of transmission from shrink; ' +
        'a shrinkage factor of 1.1200 for liquefaction, storage and loading; the energy loaded from loaded',
    );
    expect(text(voyages, { ...whole(VOYAGES), columns: [{ output: 'total_co2e', name: 'Emissions' }] })).toBe(
      'Calculate Emissions for the cargo in each row, by the energy delivered in energy: ' +
        'everything before the loading: CO₂ equivalent in upstream, secondary data; ' +
        'the ballast voyage: heavy fuel oil in oil empty, an empty cell as none; ' +
        'the ballast voyage: LNG in slow-speed Otto engines in gas empty; ' +
        'the laden voyage: LNG in slow-speed Otto engines in gas laden; ' +
        'the laden voyage: LNG in medium-speed Otto engines in generators, 7.9 % of it unburned, 2.74 t of CO₂ for each tonne that burned; ' +
        'the laden voyage: methane in vented, an empty cell as none; ' +
        'the emission factors of Regulation (EU) 2015/757 (EU MRV) as amended in 2023; ' +
        'the warming potentials of the IPCC fifth assessment report, over 100 years',
    );
  });

  it('says typed amounts with their unit, and typed potentials', () => {
    const s: EmissionStep = {
      kind: 'cargo_emissions',
      delivered: { energy: 'energy' },
      sources: [
        { place: 'before_loading', gas: 'ch4', from: { value: 0.02, unit: 'kg/MMBtu' }, per: 'delivered', ...primary },
        { place: 'voyage', gas: 'n2o', from: { value: 1, unit: 't' }, ...primary },
      ],
      potentials: { ch4: 29.8, n2o: 273 },
      columns: [{ output: 'total_co2e', name: 'Emissions' }],
    };
    expect(text(voyages, s)).toBe(
      'Calculate Emissions for the cargo in each row, by the energy delivered in energy: ' +
        'everything before the loading: methane of 0.02 kg/MMBtu for the energy delivered; ' +
        'both voyages: nitrous oxide of 1 t; ' +
        'warming potentials of 29.8 for methane and 273 for nitrous oxide',
    );
  });

  it('has a template for each part, whose names a translation holds', () => {
    const described = textOf(describeStep(whole(VOYAGES), voyages.schema));
    const templates: string[] = [];
    const walk = (t: ReturnType<typeof textOf>) => {
      templates.push(t.template);
      for (const v of t.values) if (typeof v !== 'string') walk(v);
    };
    walk(described);
    expect(templates).toContain('heavy fuel oil');
    expect(templates).toContain('{0} in {1}');
    expect(templates).toContain('the emission factors of {0}');
    expect(templates).toContain('IPCC fifth assessment report, over 100 years');
  });
});

describe('an emissions step is refused', () => {
  const ds = table(
    {
      energy: 'MMBtu',
      loaded: 'MMBtu',
      lng: 't',
      oil: 't',
      gas: 't',
      stage: 'kgCO2e/MMBtu',
      plain: null,
      ship: 'text',
    },
    [
      [3_000_000, 3_200_000, 60_000, 100, 2000, 5, 1, 'Ship A'],
      [3_000_000, 3_200_000, 60_000, 100, null, 5, 1, 'Ship B'],
    ],
  );
  const fuel: EmissionSource = { place: 'laden', fuel: 'hfo', from: { column: 'oil' }, ...primary };
  const stage: EmissionSource = {
    place: 'liquefaction',
    gas: 'co2e',
    from: { column: 'stage' },
    per: 'leaving',
    ...secondary,
  };
  const good: EmissionStep = {
    kind: 'cargo_emissions',
    delivered: { energy: 'energy' },
    loaded: 'loaded',
    sources: [fuel, stage],
    factors: 'eu-mrv-2023',
    potentials: AR5,
    columns: [{ output: 'total_co2e', name: 'Emissions' }],
  };
  /** The step with other settings, as a project holds it: a member that is undefined is left out. */
  const with_ = (over: Record<string, unknown>) =>
    JSON.parse(JSON.stringify({ ...good, ...over })) as unknown as EmissionStep;
  /** The step whose first source has other settings. */
  const source = (over: Record<string, unknown>, of: EmissionSource = fuel) =>
    with_({ sources: [{ ...of, ...over }, stage] });

  it('not when nothing is wrong with it', () => {
    expect(refusal(ds, good)).toBe('accepted');
  });

  it.each([
    [{ delivered: {} }, 'The step does not say which column holds the energy delivered.'],
    [{ delivered: { energy: 'energy', mass: 4 } }, 'The step does not say which column holds the LNG delivered.'],
    [{ loaded: 4 }, 'The step does not say which column holds the energy loaded.'],
    [{ sources: [] }, 'The step names nothing that was burned or emitted.'],
    [{ sources: 'oil' }, 'The step names nothing that was burned or emitted.'],
    [{ sources: Array.from({ length: 51 }, () => fuel) }, 'The step names 51 sources, more than 50.'],
    [{ factors: undefined }, 'The step names a fuel, and no listed table of emission factors.'],
    [{ factors: 'eu-mrv-2016' }, 'The step names a fuel, and no listed table of emission factors.'],
    [{ sources: [stage] }, 'The step names a table of emission factors, and no fuel that it would be used for.'],
    [
      { sources: [stage], factors: undefined },
      'The step gives warming potentials, and no fuel, methane or nitrous oxide that they would be used for.',
    ],
    [{ potentials: undefined }, 'The step does not say how much methane and nitrous oxide warm compared with CO₂.'],
    [{ potentials: { set: 'ar3' } }, 'The step does not say how much methane and nitrous oxide warm'],
    [{ potentials: { set: 'ar5-100', ch4: 28 } }, 'The step does not say how much methane and nitrous oxide warm'],
    [{ potentials: { ch4: 28 } }, 'The warming potential of nitrous oxide is given as undefined, which is not'],
    [{ potentials: { ch4: 0, n2o: 265 } }, 'The warming potential of methane is given as 0, which is not a number'],
  ])('when its settings do not say what they should: %j', (over, message) => {
    expect(refusal(ds, with_(over))).toContain(message);
  });

  it.each([
    [{ place: 'sea' }, 'Source 1 does not say where it was burned or emitted.'],
    [{ fuel: undefined }, 'Source 1 does not say what was burned or emitted.'],
    [{ gas: 'co2' }, 'Source 1 does not say what was burned or emitted.'],
    [{ fuel: 'coal' }, 'Source 1 does not say what was burned or emitted.'],
    [{ fuel: undefined, gas: 'sf6' }, 'Source 1 does not say what was burned or emitted.'],
    [
      { place: 'liquefaction' },
      'Source 1 is heavy fuel oil, which is counted for a voyage and not for liquefaction, storage and loading.',
    ],
    [{ per: 'delivered' }, 'Source 1 is heavy fuel oil, which is given by its mass and not for a unit of energy.'],
    [{ slip: 1 }, 'Source 1 gives the share of heavy fuel oil that leaves unburned, which is counted only for LNG.'],
    [{ fuel: 'lng_otto_slow', slip: 101 }, 'The share of source 1 that leaves unburned is given as 101, which is not'],
    [{ fuel: 'lng_otto_slow', slip: null }, 'The share of source 1 that leaves unburned is given as null'],
    [{ co2: 56.1 }, 'The CO₂ of source 1 is given as 56.1 t for each tonne of fuel, which is not a number above 0'],
    [{ co2: 0 }, 'and up to 3.67, what pure carbon gives.'],
    [{ from: {} }, 'Source 1 does not say how much it was.'],
    [{ from: { column: 'oil', value: 1, unit: 't' } }, 'Source 1 does not say how much it was.'],
    [{ from: { unit: 't' } }, 'Source 1 does not say how much it was.'],
    [{ from: { value: -4, unit: 't' } }, 'Source 1 is given as -4, which is not a number of zero or more.'],
    [{ from: { value: '4', unit: 't' } }, 'Source 1 is given as "4", which is not a number of zero or more.'],
    [{ data: undefined }, 'Source 1 does not say whether its data are primary or secondary.'],
    [{ blank: 'zero' }, 'Source 1 says of an empty cell something other than that it means none, or has no column.'],
    [{ blank: 'none', from: { value: 4, unit: 't' } }, 'Source 1 says of an empty cell something other than'],
    [{ note: ' ' }, 'The note of source 1 is not a text of 1 to 200 characters.'],
    [{ note: 'x'.repeat(201) }, 'The note of source 1 is not a text of 1 to 200 characters.'],
  ])('when a fuel is not one it counts, or is given what cannot be: %j', (over, message) => {
    expect(refusal(ds, source(over))).toContain(message);
  });

  it('not for a note of 200 characters, each counted once', () => {
    expect(refusal(ds, source({ note: '\u{1F6A2}'.repeat(200) }))).toBe('accepted');
  });

  const methane: EmissionSource = { place: 'laden', gas: 'ch4', from: { column: 'gas' }, blank: 'none', ...primary };
  it.each([
    [{ slip: 2 }, 'Source 1 is methane and not a fuel, so it has no share that leaves unburned and no CO₂ factor.'],
    [{ per: 'used' }, 'Source 1 does not say for which energy it is.'],
    [
      { per: 'leaving' },
      'Source 1 is for the energy that left a stage, and the laden voyage is counted by the energy delivered.',
    ],
    [
      { gas: 'ch4_of_co2e' },
      'Source 1 is methane that a CO₂ equivalent already holds, and the step gives no CO₂ equivalent for the laden voyage.',
    ],
    [{ per: 'delivered' }, 'Source 1 is in t, an amount for each cargo, and says for which energy it is.'],
    [
      { from: { column: 'stage' }, blank: undefined },
      'Source 1 is in kgCO2e/MMBtu, which is not a unit of mass or mass per unit of energy. Give it in kg, t, lb, kg/MMBtu,',
    ],
  ])('when a gas is not given as it should be: %j', (over, message) => {
    const step = source(over, methane);
    step.sources = step.sources.slice(0, 1);
    const { factors: _none, ...rest } = step;
    expect(refusal(ds, rest)).toContain(message);
  });

  it('when something would be counted twice', () => {
    const all: EmissionSource = { place: 'before_loading', gas: 'co2e', from: { value: 1, unit: 'tCO2e' }, ...primary };
    expect(refusal(ds, with_({ sources: [fuel, stage, all] }))).toBe(
      'The step gives everything before the loading as one figure and liquefaction, storage and loading by itself, which would count it twice. Leave one of the two out.',
    );
  });

  it('when a figure for the energy leaving a stage cannot be taken to the cargo', () => {
    const at = (place: string) => [fuel, { ...stage, place }];
    const factor = { value: 1.08 };
    expect(refusal(ds, with_({ loaded: undefined }))).toContain(
      'Source 2 is for the energy that left liquefaction, storage and loading, and the step does not say how much energy was loaded.',
    );
    expect(refusal(ds, with_({ sources: at('transmission') }))).toContain(
      'Source 2 is for the energy that left transmission, and the step does not say how much of it liquefaction, storage and loading used up.',
    );
    expect(refusal(ds, with_({ sources: at('production'), shrinkage: { liquefaction: factor } }))).toContain(
      'Source 2 is for the energy that left production and gathering, and the step does not say how much of it transmission used up.',
    );
    expect(refusal(ds, with_({ shrinkage: { liquefaction: factor } }))).toContain(
      'The step gives the shrinkage factor of liquefaction, storage and loading, and no source is for the energy that left a stage before it.',
    );
    expect(refusal(ds, with_({ shrinkage: 1.08 }))).toContain('The shrinkage factors are not given stage by stage.');
    for (const [given, as] of [
      [{ value: 0.08 }, '0.08'],
      [{ value: 'x' }, '"x"'],
      [{}, 'undefined'],
      [8, 'undefined'],
    ] as const) {
      expect(refusal(ds, with_({ sources: at('transmission'), shrinkage: { liquefaction: given } }))).toContain(
        `The shrinkage factor of liquefaction, storage and loading is given as ${as}, which is not a number of 1 or more.`,
      );
    }
    const both = { transmission: { value: 1 }, liquefaction: { column: 'plain' } };
    expect(refusal(ds, with_({ sources: at('production'), shrinkage: both }))).toBe('accepted');
    const same = { transmission: { column: 'plain' }, liquefaction: { column: 'plain' } };
    expect(refusal(ds, with_({ sources: at('production'), shrinkage: same }))).toContain(
      'plain is chosen for the shrinkage factor of transmission and for the shrinkage factor of liquefaction, storage and loading.',
    );
    expect(
      refusal(ds, with_({ sources: at('transmission'), shrinkage: { liquefaction: { column: 'lng' } } })),
    ).toContain(
      'lng is in t, and the shrinkage factor of liquefaction, storage and loading is a ratio without a unit.',
    );
  });

  it('when a column or a unit is not what it is chosen for', () => {
    expect(refusal(ds, with_({ delivered: { energy: 'oil' } }))).toContain(
      'oil is in t, which is not a unit of energy.',
    );
    expect(refusal(ds, with_({ delivered: { energy: 'plain' } }))).toContain(
      'plain has no unit, and the energy delivered needs one. Set the column unit first, such as MMBtu.',
    );
    expect(refusal(ds, with_({ delivered: { energy: 'energy', mass: 'loaded' } }))).toContain(
      'loaded is in MMBtu, which is not a unit of mass.',
    );
    expect(refusal(ds, with_({ loaded: 'energy' }))).toContain(
      'energy is chosen for the energy delivered and for the energy loaded.',
    );
    expect(refusal(ds, source({ from: { column: 'ship' } }))).toContain(
      'ship holds string values, and the amount of source 1 is a number.',
    );
    expect(refusal(ds, source({ from: { column: 'plain' } }))).toContain(
      'plain has no unit, and the amount of source 1 needs one.',
    );
    expect(refusal(ds, source({ from: { column: 'stage' } }))).toContain(
      'Source 1 is in kgCO2e/MMBtu, which is not a unit of mass. Give it in kg, t, lb, or correct its unit first.',
    );
    expect(refusal(ds, source({ from: { value: 4, unit: 'barrels of it' } }))).toContain(
      'There is no unit barrels of it in the unit registry.',
    );
    expect(refusal(ds, with_({ sources: [fuel, { ...stage, per: undefined }] }))).toContain(
      'Source 2 is in kgCO2e/MMBtu, for each unit of energy, and does not say for which energy.',
    );
    expect(refusal(ds, source({ from: { column: 'nowhere' } }))).toContain('There is no column nowhere at this step.');
  });

  it('when a value it is to give is not one, or its settings do not lead to it', () => {
    const columns = (...listed: unknown[]) => with_({ columns: listed });
    expect(refusal(ds, with_({ columns: 'all' }))).toContain('The new columns are not a list of values and names.');
    expect(refusal(ds, columns())).toContain('The step calculates no value.');
    expect(refusal(ds, columns({ output: 'sulphur', name: 'S' }))).toContain(
      'An emissions step does not calculate sulphur.',
    );
    expect(refusal(ds, columns({ output: 'total_ch4', name: 'CH4' }))).toContain(
      'With these settings the step does not calculate total_ch4: no source gives it, or one leaves open how much of its CO₂ equivalent is methane.',
    );
    expect(refusal(ds, columns({ output: 'ballast_co2e', name: 'Ballast' }))).toContain(
      'With these settings the step does not calculate ballast_co2e',
    );
    expect(refusal(ds, columns({ output: 'total_co2e', name: 'oil' }))).toContain(
      'There is already a column named oil.',
    );
    expect(
      refusal(ds, columns({ output: 'total_co2e', name: 'A' }, { output: 'total_intensity', name: 'A' })),
    ).toContain('Two of the new columns are named A.');
  });

  it('when it would give no cargo all its values, by the reason of the most rows', () => {
    const empty = table({ energy: 'MMBtu', gas: 't' }, [
      [3_000_000, null],
      [-1, 5],
      [3_000_000, null],
    ]);
    const s: EmissionStep = {
      kind: 'cargo_emissions',
      delivered: { energy: 'energy' },
      sources: [{ place: 'voyage', gas: 'co2', from: { column: 'gas' }, ...primary }],
      columns: [{ output: 'total_co2e', name: 'Emissions' }],
    };
    expect(refusal(empty, s)).toBe(
      'No cargo has all the values the step needs: row 1 has no value in gas. Check that each value is read from the column that holds it, or say that an empty cell means none.',
    );
    const negative = table({ energy: 'MMBtu', gas: 't' }, [[3_000_000, -2.5]]);
    expect(refusal(negative, s)).toBe(
      'No cargo has all the values the step needs: row 1 has -2.5 in gas, which cannot be. Check that each value is read from the column that holds it, and the unit of each column.',
    );
    // A table without rows has nothing to say about it.
    expect(refusal(table({ energy: 'MMBtu', gas: 't' }, []), s)).toBe('accepted');
  });

  it('with fifty sources not, and its description still nests within what a project may hold', () => {
    const sources = Array.from({ length: 50 }, (_, i): EmissionSource => ({
      place: 'laden',
      fuel: MARINE_FUELS[i % MARINE_FUELS.length] ?? 'hfo',
      from: { value: i + 1, unit: 't' },
      co2: 2.7,
      ...secondary,
    }));
    const step = with_({ sources, loaded: undefined });
    expect(refusal(ds, step)).toBe('accepted');
    const depth = (t: ReturnType<typeof textOf>): number =>
      1 + Math.max(0, ...t.values.map((v) => (typeof v === 'string' ? 0 : 1 + depth(v))));
    expect(depth(textOf(describeStep(step, ds.schema)))).toBeLessThan(200);
    expect(validateStep(step, ds.schema, state(ds)).ok).toBe(true);
  });
});
