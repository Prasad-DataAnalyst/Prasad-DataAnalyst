import { describe, expect, it } from 'vitest';
import type { ColumnSchema, LogicalType, MethaneRole } from '@tw/model';
import { roleColumns, roleFields, roleFromFields, sameRole } from './methane-role-form';

function column(id: string, name: string, type: LogicalType, derived = false): ColumnSchema {
  return {
    id,
    name,
    type: { value: type, confidence: 'high', assumed: false, source: 'detected', method: 'test', evidence: '' },
    ...(derived ? { derivedFrom: { column: 'c0', step: 's1' } } : {}),
  } as unknown as ColumnSchema;
}

const COLUMNS = [
  column('c0', 'Site name', 'string'),
  column('c1', 'Source site', 'string'),
  column('c2', 'Tag', 'integer'),
  column('c3', 'Rate', 'number'),
  column('c4', 'Detected at', 'datetime'),
  column('c5', 'Asset (derived)', 'string', true),
];

const SURVEY: MethaneRole = { kind: 'measurements', site: 'c0', asset: null, source: 'c3', technology: 'aerial-lidar' };

describe('the methane role form', () => {
  it('offers own columns of text or whole numbers, and any the role names now', () => {
    expect(roleColumns(COLUMNS, null).map((c) => c.id)).toEqual(['c0', 'c1', 'c2']);
    expect(roleColumns(COLUMNS, SURVEY).map((c) => c.id)).toEqual(['c0', 'c1', 'c2', 'c3']);
  });

  it('starts from the role, or from the columns whose names say site, asset and source, each once', () => {
    expect(roleFields(SURVEY, COLUMNS)).toEqual({
      kind: 'measurements',
      site: 'c0',
      asset: '',
      source: 'c3',
      technology: 'aerial-lidar',
    });
    // "Source site" says site too, but the site is already "Site name".
    expect(roleFields(null, roleColumns(COLUMNS, null))).toEqual({
      kind: '',
      site: 'c0',
      asset: '',
      source: 'c1',
      technology: '',
    });
  });

  it('makes the role, with a technology for measurements only, or none', () => {
    const fields = { kind: 'inventory', site: 'c0', asset: '', source: 'c1', technology: 'aerial-lidar' } as const;
    expect(roleFromFields(fields)).toEqual({
      kind: 'inventory',
      site: 'c0',
      asset: null,
      source: 'c1',
      technology: null,
    });
    expect(roleFromFields({ ...fields, kind: 'measurements' })?.technology).toBe('aerial-lidar');
    expect(roleFromFields({ ...fields, kind: 'measurements', technology: '' })?.technology).toBeNull();
    expect(roleFromFields({ ...fields, kind: '' })).toBeNull();
    expect(sameRole(roleFromFields(roleFields(SURVEY, COLUMNS)), SURVEY)).toBe(true);
    expect(sameRole(SURVEY, { ...SURVEY, asset: 'c2' })).toBe(false);
    expect(sameRole(null, null)).toBe(true);
    expect(sameRole(SURVEY, null)).toBe(false);
  });
});
