import {
  GAS_PROPERTIES,
  METERING_TEMPERATURES,
  NO_CONVENTIONS,
  detection,
  gasPropertyUnit,
  type ColumnSchema,
  type Step,
  type StepInput,
} from '@tw/model';
import { Overlay, RowSet, TableBuilder, type Dataset } from '@tw/table';
import { getUnit } from '@tw/units';
import { describe, expect, it } from 'vitest';
import { asRecorded, buildWorkingView, validateStep, type GasStep, type StepState } from './index';

/** Rows of shares in the columns c0, c1 and so on, of the names given. */
function analyses(names: string[], rows: (number | null)[][]): Dataset {
  const det = <T>(v: T) => detection(v, 'high', 'test', 'test fixture');
  const columns = names.map((name, i): ColumnSchema => ({
    id: `c${i}`,
    name,
    sourceHeader: [name],
    sourceIndex: i,
    type: det('number'),
    role: det('measure'),
    unit: det<string | null>('%'),
    quantity: 'fraction',
    nullMarkers: det<string[]>([]),
  }));
  const b = new TableBuilder(columns.map((c) => ({ id: c.id, type: c.type.value })));
  rows.forEach((shares, i) =>
    b.pushRow(
      i + 2,
      shares.map((value) => ({ ok: true as const, value })),
    ),
  );
  return b.finish({
    datasetId: 'd1',
    name: 'analyses',
    source: { fileId: 'c'.repeat(64), fileName: 'analyses.csv', format: 'csv' },
    columns,
    crs: null,
    geometryColumn: null,
    partial: false,
  });
}

const gas = (over: Partial<GasStep> = {}): GasStep => ({
  kind: 'gas_properties',
  components: [
    { component: 'nitrogen', column: 'c2' },
    { component: 'methane', column: 'c0' },
  ],
  combustionTemperature: 15,
  meteringTemperature: 15,
  tolerance: 1,
  columns: [
    { property: 'density', name: 'Density' },
    { property: 'total', name: 'Total' },
  ],
  ...over,
});

const state = (ds: Dataset, steps: Step[]): StepState => ({
  overlay: new Overlay(),
  excluded: new RowSet(ds.rowCount),
  steps,
});

describe('gas properties in the working view', () => {
  it("come after the last component's column in the view, whatever order the step names them in", () => {
    const ds = analyses(['Methane', 'Flow', 'Nitrogen', 'Remark no.'], [[95, 10, 5, 1]]);
    const { schema } = buildWorkingView(ds, state(ds, [{ ...gas(), id: 's1', seq: 5 }]));
    expect(schema.columns.map((c) => c.id)).toEqual(['c0', 'c1', 'c2', 'c2~gas_Density', 'c2~gas_Total', 'c3']);
    // They are made from the first component the step names.
    expect(schema.columns[3]).toMatchObject({ sourceIndex: 2, derivedFrom: { column: 'c2', step: 's1' } });
  });

  it('read the shares of one component in two columns as one share', () => {
    const ds = analyses(
      ['C6', 'n-Hexane', 'Methane'],
      [
        [0.25, 0.75, 99],
        [1, null, 99],
      ],
    );
    const components = [
      { component: 'n-hexane', column: 'c0' },
      { component: 'n-hexane', column: 'c1' },
      { component: 'methane', column: 'c2' },
    ];
    const view = buildWorkingView(ds, state(ds, [{ ...gas({ components }), id: 's1', seq: 5 }]));
    expect(view.value(0, 'c0~gas_Density')).toBe(view.value(1, 'c0~gas_Density'));
    expect(view.value(0, 'c0~gas_Density')).toBeGreaterThan(0.68);
  });

  it('allow for how doubles add in a new step, and not in one recorded without saying so', () => {
    const ds = analyses(['C1', 'C2', 'C3', 'nC4', 'N2'], [[92.51, 2.55, 1.28, 0.12, 3.54]]);
    const components = ['methane', 'ethane', 'propane', 'n-butane', 'nitrogen'].map((component, i) => ({
      component,
      column: `c${i}`,
    }));
    const earlier = gas({ components, tolerance: 0 });
    const density = (step: StepInput) =>
      buildWorkingView(ds, state(ds, [{ ...step, id: 's1', seq: 5 }])).value(0, 'c0~gas_Density');
    expect(density(earlier)).toBeNull();
    expect(density(asRecorded(earlier))).toBeGreaterThan(0.7);
    // Whatever a new step is given; other steps stay as they are.
    expect(asRecorded({ ...earlier, rounding: 5 })).toEqual({ ...earlier, rounding: 1e-10 });
    const other: StepInput = { kind: 'select_columns', columnIds: ['c0'] };
    expect(asRecorded(other)).toBe(other);
  });

  it('have a unit of the registry, in one quantity at every metering temperature', () => {
    for (const property of GAS_PROPERTIES) {
      const units = METERING_TEMPERATURES.map((t) => gasPropertyUnit(property, t));
      const quantities = new Set(units.map((u) => (u === null ? null : getUnit(u)?.quantity)));
      expect(quantities.size, property).toBe(1);
      expect([...quantities], property).not.toContain(undefined);
    }
  });
});

describe('the reference temperatures and the conventions', () => {
  it('count when a new step is checked, and the standard conditions of volumes do not', () => {
    const { schema } = analyses(['Methane', 'Flow', 'Nitrogen'], [[95, 10, 5]]);
    const conventions = { ...NO_CONVENTIONS, standardConditions: 'std-0C-101.325kPa' as const };
    expect(validateStep(gas(), schema, { conventions })).toEqual({ ok: true });
    expect(validateStep(gas(), schema, { conventions: { ...conventions, meteringTemperature: 0 } })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });
});
