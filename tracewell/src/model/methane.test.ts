import { describe, expect, it } from 'vitest';
import {
  methaneRoleProblem,
  putTechnology,
  recordedRole,
  recordedTechnology,
  roleOfEntry,
  technologyProblem,
  type MethaneRole,
  type MethaneTechnology,
} from './methane';

const T: MethaneTechnology = {
  id: 'aerial-lidar',
  name: 'Aerial gas-mapping LiDAR',
  platform: 'aircraft',
  temporalCoverage: 'snapshot',
  scale: 'source',
  detectionThreshold: { low: 1, high: 3 },
  quantificationUncertainty: 87,
  siteLevel: true,
  references: ['A published test'],
  note: '',
};

const problem = (over: Record<string, unknown>) => technologyProblem({ ...T, ...over })?.text ?? null;

describe('technologyProblem', () => {
  it('accepts a technology, and one that states no values and so needs no reference', () => {
    expect(technologyProblem(T)).toBeNull();
    expect(problem({ detectionThreshold: null, quantificationUncertainty: null, references: [] })).toBeNull();
  });

  it('names what is wrong, in the order the members are checked', () => {
    expect(technologyProblem([])?.text).toBe('the technology is not an object');
    const { note: _note, ...noNote } = T;
    expect(technologyProblem(noNote)?.text).toBe('the technology has no note');
    expect(problem({ id: 3 })).toBe('the ID is not text');
    expect(problem({ id: 'a-' })).toBe(
      'the ID a- is not 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit',
    );
    expect(problem({ id: 'x'.repeat(41) })).toMatch(/^the ID x+ is not 1 to 40/);
    expect(problem({ name: 'x'.repeat(81) })).toBe('the name is longer than 80 characters');
    expect(problem({ temporalCoverage: 'daily' })).toBe('the temporal coverage is not continuous or snapshot');
    expect(problem({ scale: 'basin' })).toBe('the scale is not source or site');
    expect(problem({ detectionThreshold: [1, 3] })).toBe('the detection threshold is not a low and a high value');
    expect(problem({ detectionThreshold: { low: 1, high: 3, unit: 'kg/h' } })).toBe(
      'the detection threshold has the unknown member unit',
    );
    expect(problem({ detectionThreshold: { low: 0, high: 3 } })).toBe(
      "the detection threshold's low and high values are not numbers greater than 0",
    );
    expect(problem({ detectionThreshold: { low: 1, high: 2_000_000 } })).toBe(
      'the detection threshold is greater than 1000000 kg/h',
    );
    expect(problem({ quantificationUncertainty: 1001 })).toBe(
      'the quantification uncertainty is not a percentage greater than 0 and at most 1000',
    );
    expect(problem({ siteLevel: 'yes' })).toBe('the site-level setting is not true or false');
    expect(problem({ references: 'A test' })).toBe('the references are not a list of text');
    expect(problem({ references: Array.from({ length: 9 }, () => 'r') })).toBe('there are more than 8 references');
    expect(problem({ references: [' '] })).toBe('a reference is empty or not text');
    expect(problem({ references: ['r'.repeat(401)] })).toBe('a reference is longer than 400 characters');
    expect(problem({ note: 1 })).toBe('the note is not text');
    expect(problem({ note: 'n'.repeat(1001) })).toBe('the note is longer than 1000 characters');
  });
});

describe('recordedTechnology and putTechnology', () => {
  it('trims texts and keeps the members in their order', () => {
    const r = recordedTechnology({ ...T, name: ' LiDAR ', references: [' a '], note: ' n ' });
    expect(Object.keys(r)).toEqual(Object.keys(T));
    expect([r.name, r.references, r.note]).toEqual(['LiDAR', ['a'], 'n']);
  });

  it('keeps built-in technologies in the library order and added ones after them', () => {
    const lib = ['a', 'b', 'c'].map((id) => ({ ...T, id }));
    const x = { ...T, id: 'x' };
    let list = putTechnology(lib, lib, 'b', null);
    list = putTechnology(list, lib, 'x', x);
    list = putTechnology(list, lib, 'b', lib[1] as MethaneTechnology);
    expect(list.map((t) => t.id)).toEqual(['a', 'b', 'c', 'x']);
    list = putTechnology(list, lib, 'a', null);
    list = putTechnology(list, lib, 'c', null);
    list = putTechnology(list, lib, 'c', lib[2] as MethaneTechnology);
    expect(list.map((t) => t.id)).toEqual(['b', 'c', 'x']);
    expect(putTechnology(list, lib, 'x', { ...x, name: 'Renamed' }).map((t) => t.name)).toEqual([
      T.name,
      T.name,
      'Renamed',
    ]);
  });
});

const ROLE: MethaneRole = {
  kind: 'operations',
  site: 'c0',
  asset: null,
  source: null,
  rate: null,
  uncertainty: null,
  time: 'c1',
  hours: 'c2',
  wind: null,
  technology: null,
};

describe('methane roles', () => {
  it('checks the shape of a role: its ten members, its kind and its column IDs', () => {
    const problem = (v: unknown) => methaneRoleProblem(v)?.text ?? null;
    expect(problem(ROLE)).toBeNull();
    expect(problem({ ...ROLE, kind: 'emissions' })).toBe(
      'the kind is not inventory, locations, measurements or operations',
    );
    const { hours: _h, rate: _r, ...partial } = ROLE;
    expect(problem(partial)).toBe('the role has no rate, hours');
    expect(problem({ ...ROLE, hours: '' })).toBe('the hours column is not a column ID or null');
    expect(problem({ ...ROLE, uncertainty: 3 })).toBe('the uncertainty column is not a column ID or null');
    expect(problem({ ...ROLE, wind: false })).toBe('the wind direction column is not a column ID or null');
    const { wind: _w, ...before } = ROLE;
    expect(problem(before)).toBe('the role has no wind');
  });

  it('records a role in member order, and reads entries of protocols 0.26 and 0.31 with the new columns unset', () => {
    const shuffled = { technology: null, wind: null, hours: 'c2', kind: 'operations', site: 'c0', time: 'c1' };
    expect(Object.keys(recordedRole({ ...ROLE, ...shuffled } as MethaneRole))).toEqual([
      'kind',
      'site',
      'asset',
      'source',
      'rate',
      'uncertainty',
      'time',
      'hours',
      'wind',
      'technology',
    ]);
    const old = { kind: 'inventory', site: 'c0', asset: null, source: 'c2', technology: null };
    expect(roleOfEntry(old)).toEqual({
      kind: 'inventory',
      site: 'c0',
      asset: null,
      source: 'c2',
      rate: null,
      uncertainty: null,
      time: null,
      hours: null,
      wind: null,
      technology: null,
    });
    const { wind: _w, ...before } = ROLE;
    expect(roleOfEntry(before)).toEqual(ROLE);
    expect(roleOfEntry(ROLE)).toEqual(ROLE);
    expect(roleOfEntry(null)).toBeNull();
  });
});
