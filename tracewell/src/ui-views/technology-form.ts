/**
 * The technology library dialog's form (FR-MET-01), as text fields: from a technology, back to
 * one, and where a technology of the project's library comes from.
 */
import type { MethaneTechnology, SpatialScale, TechnologyPlatform, TemporalCoverage } from '@tw/model';

/** Where a technology of the project's library comes from. */
export type TechnologyOrigin = 'library' | 'edited' | 'added';

export function technologyOrigin(t: MethaneTechnology, library: readonly MethaneTechnology[]): TechnologyOrigin {
  const built = library.find((x) => x.id === t.id);
  if (built === undefined) return 'added';
  return JSON.stringify(built) === JSON.stringify(t) ? 'library' : 'edited';
}

/** The dialog's fields, as text. */
export interface TechnologyFields {
  id: string;
  name: string;
  platform: string;
  coverage: string;
  scale: string;
  low: string;
  high: string;
  uncertainty: string;
  siteLevel: boolean;
  references: string;
  note: string;
}

export function technologyFields(t: MethaneTechnology | undefined): TechnologyFields {
  return {
    id: t?.id ?? '',
    name: t?.name ?? '',
    platform: t?.platform ?? '',
    coverage: t?.temporalCoverage ?? '',
    scale: t?.scale ?? '',
    low: t?.detectionThreshold == null ? '' : String(t.detectionThreshold.low),
    high: t?.detectionThreshold == null ? '' : String(t.detectionThreshold.high),
    uncertainty: t?.quantificationUncertainty == null ? '' : String(t.quantificationUncertainty),
    siteLevel: t?.siteLevel ?? false,
    references: t?.references.join('\n') ?? '',
    note: t?.note ?? '',
  };
}

/** A number as typed; empty or unreadable is not a number, which the engine then explains. */
function typedNumber(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text.trim());
}

/**
 * The technology the fields state. Both threshold values empty is no threshold; one alone is
 * sent as it is, and the engine says what is missing. Each line of the references is one.
 */
export function technologyFromFields(f: TechnologyFields): MethaneTechnology {
  const noThreshold = f.low.trim() === '' && f.high.trim() === '';
  return {
    id: f.id.trim(),
    name: f.name,
    platform: f.platform as TechnologyPlatform,
    temporalCoverage: f.coverage as TemporalCoverage,
    scale: f.scale as SpatialScale,
    detectionThreshold: noThreshold ? null : { low: typedNumber(f.low), high: typedNumber(f.high) },
    quantificationUncertainty: f.uncertainty.trim() === '' ? null : typedNumber(f.uncertainty),
    siteLevel: f.siteLevel,
    references: f.references
      .split('\n')
      .map((r) => r.trim())
      .filter((r) => r !== ''),
    note: f.note,
  };
}
