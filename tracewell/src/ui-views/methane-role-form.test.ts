import { describe, expect, it } from 'vitest';
import type { ColumnSchema, LogicalType, MethaneRole, QuantityKind } from '@tw/model';
import { ROLE_PARTS, fitsPart, partColumns, roleFields, roleFromFields, sameRole } from './methane-role-form';

function column(
  id: string,
  name: string,
  type: LogicalType,
  unit: [string, QuantityKind] | null = null,
  derived = false,
): ColumnSchema {
  return {
    id,
    name,
    type: { value: type, confidence: 'high', assumed: false, source: 'detected', method: 'test', evidence: '' },
    unit: {
      value: unit?.[0] ?? null,
      confidence: 'high',
      assumed: false,
      source: 'detected',
      method: 'test',
      evidence: '',
    },
    quantity: unit?.[1] ?? null,
    ...(derived ? { derivedFrom: { column: 'c0', step: 's1' } } : {}),
  } as unknown as ColumnSchema;
}

const COLUMNS = [
  column('c0', 'Site name', 'string'),
  column('c1', 'Source site', 'string'),
  column('c2', 'Tag', 'integer'),
  column('c3', 'Rate', 'number', ['kg/h', 'mass_rate']),
  column('c4', 'Detected at', 'datetime'),
  column('c5', 'Asset (derived)', 'string', null, true),
  column('c6', 'Emitted', 'number', ['t', 'mass']),
  column('c7', 'Uncertainty', 'number', ['%', 'fraction']),
  column('c8', 'Hours on', 'number'),
  column('c9', 'Days on', 'integer', ['d', 'time']),
  column('c10', 'Flow', 'number', ['bbl/d', 'volume_rate']),
  column('c11', 'Wind direction', 'number'),
  column('c12', 'Wind speed', 'number', ['m/s', 'velocity']),
];

const SURVEY: MethaneRole = {
  kind: 'measurements',
  site: 'c0',
  asset: null,
  source: 'c3',
  rate: null,
  uncertainty: null,
  time: null,
  hours: null,
  wind: null,
  technology: 'aerial-lidar',
};

const ids = (cs: ColumnSchema[]) => cs.map((c) => c.id);

describe('the methane role form', () => {
  it('offers, for each part, own columns of the type and unit it reads, and the one the role names now', () => {
    expect(ids(partColumns(COLUMNS, 'site', 'inventory', null))).toEqual(['c0', 'c1', 'c2', 'c9']);
    expect(ids(partColumns(COLUMNS, 'source', 'measurements', SURVEY))).toEqual(['c0', 'c1', 'c2', 'c3', 'c9']);
    // An inventory's rate can be a mass over the period; a measurement's cannot.
    expect(ids(partColumns(COLUMNS, 'rate', 'inventory', null))).toEqual(['c3', 'c6']);
    expect(ids(partColumns(COLUMNS, 'rate', 'measurements', null))).toEqual(['c3']);
    expect(ids(partColumns(COLUMNS, 'uncertainty', 'inventory', null))).toEqual(['c2', 'c7', 'c8', 'c11']);
    expect(ids(partColumns(COLUMNS, 'time', 'operations', null))).toEqual(['c4']);
    expect(ids(partColumns(COLUMNS, 'hours', 'operations', null))).toEqual(['c2', 'c8', 'c9', 'c11']);
    // A wind direction is in degrees, from a number column with no unit: the registry has no unit of angle.
    expect(ids(partColumns(COLUMNS, 'wind', 'measurements', null))).toEqual(['c2', 'c8', 'c11']);
    expect(fitsPart(COLUMNS[12] as ColumnSchema, 'wind', 'measurements')).toBe(false);
    expect(fitsPart(COLUMNS[10] as ColumnSchema, 'rate', 'inventory')).toBe(false);
    expect(fitsPart(COLUMNS[2] as ColumnSchema, 'hours', 'operations')).toBe(true);
  });

  it('starts from the role, or from the columns whose names suggest each part and that fit it, each once', () => {
    expect(roleFields(SURVEY, COLUMNS)).toEqual({
      kind: 'measurements',
      site: 'c0',
      asset: '',
      source: 'c3',
      rate: '',
      uncertainty: '',
      time: '',
      hours: '',
      wind: '',
      technology: 'aerial-lidar',
    });
    // "Source site" says site too, but the site is already "Site name"; the derived asset is not offered.
    expect(roleFields(null, COLUMNS)).toEqual({
      kind: '',
      site: 'c0',
      asset: '',
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: 'c4',
      hours: 'c8',
      wind: 'c11',
      technology: '',
    });
  });

  it('makes the role from the parts its kind has, an uncertainty only with a rate, a technology for measurements only', () => {
    const fields = {
      kind: 'inventory',
      site: 'c0',
      asset: '',
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: 'c4',
      hours: 'c8',
      wind: 'c11',
      technology: 'aerial-lidar',
    } as const;
    expect(roleFromFields(fields)).toEqual({
      kind: 'inventory',
      site: 'c0',
      asset: null,
      source: 'c1',
      rate: 'c3',
      uncertainty: 'c7',
      time: null,
      hours: null,
      wind: null,
      technology: null,
    });
    expect(roleFromFields({ ...fields, rate: '' })).toMatchObject({ rate: null, uncertainty: null });
    expect(roleFromFields({ ...fields, kind: 'measurements' })).toMatchObject({
      time: 'c4',
      hours: null,
      wind: 'c11',
      technology: 'aerial-lidar',
    });
    expect(roleFromFields({ ...fields, kind: 'measurements', technology: '' })?.technology).toBeNull();
    expect(roleFromFields({ ...fields, kind: 'locations' })).toMatchObject({
      rate: null,
      uncertainty: null,
      time: null,
    });
    expect(roleFromFields({ ...fields, kind: 'operations' })).toEqual({
      kind: 'operations',
      site: 'c0',
      asset: null,
      source: null,
      rate: null,
      uncertainty: null,
      time: 'c4',
      hours: 'c8',
      wind: null,
      technology: null,
    });
    expect(roleFromFields({ ...fields, kind: '' })).toBeNull();
    expect(ROLE_PARTS.operations).toEqual(['site', 'hours', 'time']);
    expect(sameRole(roleFromFields(roleFields(SURVEY, COLUMNS)), SURVEY)).toBe(true);
    expect(sameRole(SURVEY, { ...SURVEY, asset: 'c2' })).toBe(false);
    expect(sameRole(SURVEY, { ...SURVEY, time: 'c4' })).toBe(false);
    expect(sameRole(SURVEY, { ...SURVEY, wind: 'c11' })).toBe(false);
    expect(sameRole(null, null)).toBe(true);
    expect(sameRole(SURVEY, null)).toBe(false);
  });
});
