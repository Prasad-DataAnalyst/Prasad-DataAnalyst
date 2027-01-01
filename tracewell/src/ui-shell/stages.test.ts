import { describe, expect, it } from 'vitest';
import { NO_CONVENTIONS, type DatasetSummary, type ProjectSummary, type StepInput } from '@tw/model';
import { stageStates } from './stages';

function dataset(over: Partial<DatasetSummary> = {}): DatasetSummary {
  return {
    id: 'd1',
    name: 'well daily',
    source: { fileId: 'a'.repeat(64), format: 'csv', locator: '' } as unknown as DatasetSummary['source'],
    rowCount: 10,
    outputRowCount: 10,
    columnCount: 4,
    assumptions: 0,
    partial: false,
    steps: [],
    signOffs: [],
    contract: null,
    place: null,
    methaneRole: null,
    ...over,
  };
}

function project(over: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: 'p_0123456789abcdef',
    name: 'Test',
    createdAt: '2026-10-19T09:00:00.000Z',
    profile: { id: 'u1', name: 'Prasad', role: 'Analyst' },
    user: { id: 'u1', name: 'Prasad', role: 'Analyst' },
    unitSystem: 'SI',
    projectArea: null,
    conventions: NO_CONVENTIONS,
    contracts: [],
    builtinPacks: [],
    newerBuiltinPacks: [],
    installedPacks: [],
    methane: {
      library: { version: '2026.1', sha256: 'c'.repeat(64), technologies: [] },
      technologies: [],
      reconciliation: null,
      investigations: [],
      attribution: null,
    },
    readOnly: false,
    dirty: false,
    lastSavedAt: null,
    originals: [],
    datasets: [],
    exports: [],
    rulePacks: [],
    auditHead: { seq: 1, hash: 'b'.repeat(64) },
    ...over,
  };
}

describe('stageStates', () => {
  it('is all idle without a project', () => {
    expect(Object.values(stageStates(null, null))).toEqual(['idle', 'idle', 'idle', 'idle', 'idle', 'idle']);
  });

  it('points at Import for an empty project', () => {
    expect(stageStates(project(), null)).toMatchObject({ import: 'active', check: 'idle' });
  });

  it('points at Check once a file is imported', () => {
    expect(stageStates(project({ datasets: [dataset()] }), null)).toEqual({
      import: 'done',
      check: 'active',
      review: 'idle',
      process: 'idle',
      extract: 'idle',
      export: 'idle',
    });
  });

  it('flags Import when an import was partial', () => {
    expect(stageStates(project({ datasets: [dataset({ partial: true })] }), null).import).toBe('attention');
  });

  it('flags Review while checked issues are open', () => {
    expect(stageStates(project({ datasets: [dataset()] }), { open: 3 })).toMatchObject({
      check: 'done',
      review: 'attention',
      process: 'active',
      extract: 'active',
      export: 'active',
    });
  });

  it('marks Review done when every issue is resolved', () => {
    expect(stageStates(project({ datasets: [dataset()] }), { open: 0 }).review).toBe('done');
  });

  it('marks Process, Extract and Export done from steps and exports', () => {
    const steps: DatasetSummary['steps'] = [
      { id: 's1', seq: 5, kind: 'convert_unit', columnId: 'c2', toUnit: 'kPa', mode: 'replace' },
      { id: 's2', seq: 6, kind: 'select_columns', columnIds: ['c0', 'c2'] },
    ];
    const exports: ProjectSummary['exports'] = [
      {
        exportId: 'e_00000001',
        profile: 'csv',
        datasetId: 'd1',
        packageName: 'x.zip',
        packageSha256: 'c'.repeat(64),
        createdAt: '2026-10-19T10:00:00.000Z',
        ok: true,
      },
    ];
    expect(stageStates(project({ datasets: [dataset({ steps })], exports }), { open: 0 })).toEqual({
      import: 'done',
      check: 'done',
      review: 'done',
      process: 'done',
      extract: 'done',
      export: 'done',
    });
  });

  it('counts every kind of step to Process or to Extract', () => {
    const steps: Record<StepInput['kind'], StepInput> = {
      convert_unit: { kind: 'convert_unit', columnId: 'c2', toUnit: 'kPa', mode: 'replace' },
      transform_crs: { kind: 'transform_crs', toCrs: 'EPSG:4326' },
      calculate: {
        kind: 'calculate',
        name: 'twice',
        expression: { op: 'add', left: { value: 1 }, right: { value: 1 } },
      },
      join: { kind: 'join', datasetId: 'd2', keys: [], columns: [] },
      local_time: { kind: 'local_time', columnId: 'c0', zone: 'Europe/London', by: [] },
      gas_properties: {
        kind: 'gas_properties',
        components: [{ component: 'methane', column: 'c1' }],
        combustionTemperature: 15,
        meteringTemperature: 15,
        tolerance: 1,
        columns: [{ property: 'gross_mass', name: 'GCV' }],
      },
      lng_energy: {
        kind: 'lng_energy',
        transfer: 'unloading',
        volume: { transferred: 'c1' },
        quality: { density: 'c2', grossMass: 'c3' },
        combustionTemperature: 15,
        energyUnit: 'MMBtu',
        columns: [{ output: 'delivered_energy', name: 'Energy' }],
      },
      boil_off: {
        kind: 'boil_off',
        readings: { quantity: 'c1', time: 'c0', by: [] },
        columns: [{ output: 'per_day', name: 'Boil-off per day' }],
      },
      cargo_emissions: {
        kind: 'cargo_emissions',
        delivered: { energy: 'c1' },
        sources: [{ place: 'before_loading', gas: 'co2e', from: { column: 'c2' }, data: 'secondary' }],
        columns: [{ output: 'total_co2e', name: 'Emissions' }],
      },
      filter: { kind: 'filter', predicate: { column: 'c0', op: 'not_null' } },
      select_columns: { kind: 'select_columns', columnIds: ['c0'] },
      resample: { kind: 'resample', time: 'c0', interval: 'day', by: [], aggregations: [], gaps: 'mark' },
    };
    for (const [kind, step] of Object.entries(steps)) {
      const extracts = ['filter', 'select_columns', 'resample'].includes(kind);
      const datasets = [dataset({ steps: [{ ...step, id: 's1', seq: 5 }] })];
      expect(stageStates(project({ datasets }), { open: 0 }), kind).toMatchObject({
        process: extracts ? 'active' : 'done',
        extract: extracts ? 'done' : 'active',
      });
    }
  });
});
