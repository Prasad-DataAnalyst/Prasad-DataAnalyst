import { describe, expect, it } from 'vitest';
import type { ColumnPlan } from '@tw/model';
import { columnFields, planFixture, planNamed } from './__fixtures__/sniff';
import { detectLatLonCrs, detectRole, isBelowDetectionLimit } from './index';

describe('detectRole on fixtures', () => {
  it('csv_latlon_swapped_out_of_range.csv: Latitude and Longitude keep their roles despite bad values', () => {
    const { plans } = planFixture('csv_latlon_swapped_out_of_range.csv');
    expect(planNamed(plans, 'Latitude').role.value).toBe('latitude');
    expect(planNamed(plans, 'Longitude').role.value).toBe('longitude');
    expect(planNamed(plans, 'Latitude').role.assumed).toBe(false);
  });

  it('csv_well_daily_golden.csv: id, time and a measure with its unit', () => {
    const { plans } = planFixture('csv_well_daily_golden.csv');
    expect(planNamed(plans, 'well_id').role.value).toBe('id');
    expect(planNamed(plans, 'date').role.value).toBe('time');
    const pressure = planNamed(plans, 'Pressure');
    expect(pressure.role.value).toBe('measure');
    expect(pressure.unit.value).toBe('psia');
    expect(pressure.quantity).toBe('pressure_abs');
    expect(pressure.sourceHeader).toEqual(['Pressure (psia)']);
  });

  it('csv_leading_zero_ids_ndl.csv: <0.5 and ND are below-detection-limit and the column stays numeric', () => {
    const { sniff, plans } = planFixture('csv_leading_zero_ids_ndl.csv');
    const benzene = columnFields(sniff, 'Benzene (ppm)').filter((v): v is string => typeof v === 'string');
    expect(benzene.filter(isBelowDetectionLimit)).toEqual(['<0.5', 'ND', '<0.5']);
    expect(columnFields(sniff, 'H2S (ppm)').filter((v) => typeof v === 'string' && isBelowDetectionLimit(v))).toEqual([
      '<1',
    ]);
    expect(planNamed(plans, 'Benzene').type.value).toBe('number');
    expect(planNamed(plans, 'sample_id').type.value).toBe('string');
  });
});

describe('isBelowDetectionLimit', () => {
  it.each(['<0.5', '< 0.5', '<0,5', '<1 ppm', 'ND', 'nd', 'n.d.', 'N.D.', 'BDL', '<LOD'])('recognises %s', (t) => {
    expect(isBelowDetectionLimit(t)).toBe(true);
  });
  it.each(['0.5', '', 'N/A', 'NDX', '<', '<abc', '> 5', 'North Dakota'])('rejects %s', (t) => {
    expect(isBelowDetectionLimit(t)).toBe(false);
  });
});

describe('detectRole rules', () => {
  it('reads abbreviated axes only with values in range', () => {
    expect(detectRole('lat', 'number', [57.4, -12], null)).toMatchObject({ value: 'latitude', confidence: 'high' });
    expect(detectRole('lat', 'number', [157.4], null)).toMatchObject({
      value: 'latitude',
      confidence: 'medium',
      assumed: true,
    });
    expect(detectRole('lon_dd', 'number', [-179.5], null).value).toBe('longitude');
  });

  it('takes no abbreviated axis from a column with a unit, and lng only beside a latitude: LNG is a cargo too', () => {
    expect(detectRole('LNG temperature', 'number', [-159.9], 'degC').value).toBe('measure');
    expect(detectRole('Long tons', 'number', [12.5], 't').value).toBe('measure');
    expect(detectRole('Lat acceleration', 'number', [0.2], 'm/s').value).toBe('measure');
    expect(detectRole('LNG temperature', 'number', [-159.9], null).value).toBe('measure');
    expect(detectRole('lng', 'number', [1.79], null).value).toBe('measure');
    expect(detectRole('lng', 'number', [1.79], null, true).value).toBe('longitude');
    expect(detectRole('site_lng', 'number', [1.79], null, true).value).toBe('longitude');
    expect(detectRole('LNG volume', 'number', [3187.2], 'm3', true).value).toBe('measure');
    expect(detectRole('Longitude', 'number', [1.79], 'm').value).toBe('longitude');
  });

  it('needs a numeric type for spatial roles', () => {
    expect(detectRole('Latitude', 'string', ['57N'], null).value).toBe('text');
  });

  it('finds easting and northing', () => {
    expect(detectRole('Easting (m)', 'number', [512000], 'm').value).toBe('easting');
    expect(detectRole('UTM northing', 'number', [6400000], 'm').value).toBe('northing');
  });

  it('takes time from the type', () => {
    expect(detectRole('when', 'datetime', [], null).value).toBe('time');
  });

  it('finds identifiers by name, including camel case', () => {
    expect(detectRole('WellID', 'string', ['A'], null).value).toBe('id');
    expect(detectRole('Meter ID', 'integer', [1, 1], null).value).toBe('id');
  });

  it('needs high cardinality for id-like words', () => {
    expect(detectRole('Tag', 'string', ['a', 'b', 'c', 'd', 'e'], null)).toMatchObject({
      value: 'id',
      confidence: 'medium',
    });
    expect(detectRole('Tag', 'string', ['a', 'a', 'a', 'a', 'b'], null).value).toBe('text');
  });

  it('takes a cargo or a voyage alone for an identifier, when its values are distinct', () => {
    const cargoes = ['26-001', '26-002', '26-003', '26-004', '26-005'];
    expect(detectRole('Cargo', 'string', cargoes, null)).toMatchObject({ value: 'id', assumed: true });
    expect(detectRole('VOYAGE', 'integer', [101, 102, 103, 104, 105], null).value).toBe('id');
    expect(detectRole('Cargo', 'string', ['LNG', 'LNG', 'LPG', 'LNG', 'LNG'], null).value).toBe('text');
    expect(detectRole('Cargo size', 'integer', [145000, 173400, 174000, 210100, 266000], null).value).toBe('measure');
  });

  it("takes ships' IMO numbers for identifiers, though they repeat, and no other figure that an IMO rule gives", () => {
    const ships = [9000001, 9000002, null, 9000001, 9000001];
    expect(detectRole('IMO no.', 'integer', ships, null)).toMatchObject({
      value: 'id',
      assumed: false,
      method: 'imo-number',
    });
    expect(detectRole('vessel_imo', 'string', ['9000001', '9000001'], null).value).toBe('id');
    expect(detectRole('CO2 by IMO factors', 'integer', [5120, 6230000, 4711], null).value).toBe('measure');
    expect(detectRole('IMO', 'integer', [900000, 9000001], null).value).toBe('measure');
    expect(detectRole('IMO', 'string', ['0900001'], null).value).toBe('text');
    expect(detectRole('IMO', 'string', [null], null).value).toBe('text');
  });

  it('finds unit columns', () => {
    expect(detectRole('UOM', 'string', ['psia'], null).value).toBe('unit');
  });

  it('makes other numbers measures and the rest text', () => {
    expect(detectRole('Choke size', 'integer', [32], null)).toMatchObject({ value: 'measure', assumed: false });
    expect(detectRole('active', 'boolean', [true], null).value).toBe('text');
    expect(detectRole('geometry', 'geometry', [], null).value).toBe('geometry');
  });
});

describe('detectRole on quality columns (D-49)', () => {
  it('finds OPC DA quality codes, and quality words under a quality or status name', () => {
    expect(detectRole('Quality', 'integer', [192, 24, 68, null], null)).toMatchObject({
      value: 'quality',
      confidence: 'high',
      method: 'opc-quality',
      assumed: false,
      evidence: 'The name says quality and every value is an OPC DA quality code; 1 of 3 say the reading is good.',
    });
    expect(detectRole('OPCQuality', 'integer', [192], null).value).toBe('quality');
    expect(detectRole('Value.Quality', 'integer', [216, 0], null).value).toBe('quality');
    expect(
      detectRole('StatusCode', 'string', ['Good', 'BadCommunicationError', 'Uncertain_LastUsableValue', 'GOOD'], null),
    ).toMatchObject({
      value: 'quality',
      confidence: 'high',
      method: 'quality-words',
      evidence:
        'The name says quality or status and every value is a quality, Good, Uncertain or Bad, as OPC UA names them; 2 of 4 are good.',
    });
    expect(detectRole('qual', 'string', ['Bad', 'Bad'], null).value).toBe('quality');
  });

  it('needs the name, a good code among OPC codes, every value a quality and no unit', () => {
    expect(detectRole('Value', 'integer', [192, 0], null).value).toBe('measure');
    expect(detectRole('Quality', 'integer', [0, 24, 68], null).value).toBe('measure');
    expect(detectRole('Quality', 'integer', [192, 300], null).value).toBe('measure');
    expect(detectRole('Quality', 'integer', [192, 128], null).value).toBe('measure');
    expect(detectRole('Quality', 'integer', [192], '%').value).toBe('measure');
    expect(detectRole('Quality', 'number', [192.5], null).value).toBe('measure');
    expect(detectRole('Status', 'integer', [192], null).value).toBe('measure');
    expect(detectRole('Status', 'string', ['Good', 'Shut-in'], null).value).toBe('text');
    expect(detectRole('Status', 'string', ['Goodwill'], null).value).toBe('text');
    expect(detectRole('Remark', 'string', ['Good', 'Bad'], null).value).toBe('text');
    expect(detectRole('Quality', 'string', [null], null).value).toBe('text');
  });
});

describe('detectLatLonCrs', () => {
  it('assumes EPSG:4326 for a latitude/longitude pair', () => {
    const { plans } = planFixture('csv_well_daily_golden.csv');
    const crs = detectLatLonCrs(plans);
    expect(crs?.value).toEqual({ code: 'EPSG:4326', source: 'assumed-latlon' });
    expect(crs?.confidence).toBe('medium');
    expect(crs?.assumed).toBe(true);
  });

  it('returns null without both axes', () => {
    const { plans } = planFixture('csv_null_markers.csv');
    expect(detectLatLonCrs(plans)).toBeNull();
    const onlyLat = plans.map((p, i): ColumnPlan => (i === 2 ? { ...p, role: { ...p.role, value: 'latitude' } } : p));
    expect(detectLatLonCrs(onlyLat)).toBeNull();
  });
});
