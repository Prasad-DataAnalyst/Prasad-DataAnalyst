import { describe, expect, it } from 'vitest';
import { technologyProblem, type MethaneTechnology } from '@tw/model';
import { technologyFields, technologyFromFields, technologyOrigin } from './technology-form';

const LIDAR: MethaneTechnology = {
  id: 'aerial-lidar',
  name: 'Aerial gas-mapping LiDAR',
  platform: 'aircraft',
  temporalCoverage: 'snapshot',
  scale: 'source',
  detectionThreshold: { low: 1, high: 3 },
  quantificationUncertainty: 87,
  siteLevel: true,
  references: ['Reference one', 'Reference two'],
  note: 'A note.',
};

describe('the technology form', () => {
  it('turns a technology into fields and back unchanged', () => {
    const f = technologyFields(LIDAR);
    expect(f).toEqual({
      id: 'aerial-lidar',
      name: 'Aerial gas-mapping LiDAR',
      platform: 'aircraft',
      coverage: 'snapshot',
      scale: 'source',
      low: '1',
      high: '3',
      uncertainty: '87',
      siteLevel: true,
      references: 'Reference one\nReference two',
      note: 'A note.',
    });
    expect(technologyFromFields(f)).toEqual(LIDAR);
  });

  it('starts a new technology empty, which the engine refuses with a reason', () => {
    const f = technologyFields(undefined);
    expect(f.id).toBe('');
    expect(f.platform).toBe('');
    expect(f.siteLevel).toBe(false);
    const t = technologyFromFields(f);
    expect(t.detectionThreshold).toBeNull();
    expect(t.quantificationUncertainty).toBeNull();
    expect(t.references).toEqual([]);
    expect(technologyProblem(t)?.text).toBe(
      'the ID  is not 1 to 40 lowercase letters, digits and hyphens that start and end with a letter or a digit',
    );
  });

  it('leaves the threshold unset only when both values are empty, and sends what cannot be read as it was typed', () => {
    const base = technologyFields(LIDAR);
    expect(technologyFromFields({ ...base, low: ' ', high: '' }).detectionThreshold).toBeNull();
    const half = technologyFromFields({ ...base, low: '2', high: '' });
    expect(half.detectionThreshold?.low).toBe(2);
    expect(half.detectionThreshold?.high).toBe('');
    expect(technologyProblem(half)?.text).toBe(
      "the detection threshold's low and high values are not numbers greater than 0",
    );
    expect(technologyFromFields({ ...base, uncertainty: 'about 20' }).quantificationUncertainty).toBe('about 20');
    expect(technologyFromFields({ ...base, uncertainty: ' 20 ' }).quantificationUncertainty).toBe(20);
  });

  it('takes one reference per line, without blank lines or surrounding spaces, and trims the ID', () => {
    const t = technologyFromFields({ ...technologyFields(LIDAR), id: ' drone-1 ', references: ' a \n\n b\n' });
    expect(t.id).toBe('drone-1');
    expect(t.references).toEqual(['a', 'b']);
  });

  it('tells a library value from a changed or an added technology', () => {
    expect(technologyOrigin(LIDAR, [LIDAR])).toBe('library');
    expect(technologyOrigin({ ...LIDAR, quantificationUncertainty: 50 }, [LIDAR])).toBe('edited');
    expect(technologyOrigin({ ...LIDAR, id: 'drone-1' }, [LIDAR])).toBe('added');
  });
});
