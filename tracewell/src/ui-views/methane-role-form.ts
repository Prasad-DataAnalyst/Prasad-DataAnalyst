/**
 * The Methane › Dataset role… form (FR-MET-02, SAD decision D-35): the fields as the dialog holds
 * them, the columns it offers and the role the fields make. The engines check the role; the form
 * only offers what can pass.
 */
import type { ColumnId, ColumnSchema, MethaneRole, MethaneRoleKind } from '@tw/model';

export interface RoleFields {
  kind: MethaneRoleKind | '';
  site: ColumnId | '';
  asset: ColumnId | '';
  source: ColumnId | '';
  technology: string;
}

const LEVELS = ['site', 'asset', 'source'] as const;

/**
 * The columns a role can name: the dataset's own columns (none a step made) of text or whole
 * numbers, and any its role names now, whatever their type.
 */
export function roleColumns(columns: readonly ColumnSchema[], role: MethaneRole | null): ColumnSchema[] {
  const named = new Set(LEVELS.map((l) => role?.[l]).filter((c): c is ColumnId => typeof c === 'string'));
  return columns.filter(
    (c) => c.derivedFrom === undefined && (c.type.value === 'string' || c.type.value === 'integer' || named.has(c.id)),
  );
}

/**
 * The form for a dataset's role; for a dataset with none, the first columns whose names say site,
 * asset and source, each column at most once.
 */
export function roleFields(role: MethaneRole | null, columns: readonly ColumnSchema[]): RoleFields {
  if (role !== null) {
    return {
      kind: role.kind,
      site: role.site ?? '',
      asset: role.asset ?? '',
      source: role.source ?? '',
      technology: role.technology ?? '',
    };
  }
  const taken = new Set<ColumnId>();
  const guess = (word: string): ColumnId | '' => {
    const c = columns.find((x) => !taken.has(x.id) && x.name.toLowerCase().includes(word));
    if (c === undefined) return '';
    taken.add(c.id);
    return c.id;
  };
  return { kind: '', site: guess('site'), asset: guess('asset'), source: guess('source'), technology: '' };
}

/** The role the form makes, or null for no methane role. Only measurements keep a technology. */
export function roleFromFields(f: RoleFields): MethaneRole | null {
  if (f.kind === '') return null;
  const column = (c: ColumnId | '') => (c === '' ? null : c);
  return {
    kind: f.kind,
    site: column(f.site),
    asset: column(f.asset),
    source: column(f.source),
    technology: f.kind === 'measurements' && f.technology !== '' ? f.technology : null,
  };
}

/** Whether two roles are the same, member by member. */
export function sameRole(a: MethaneRole | null, b: MethaneRole | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.kind === b.kind &&
    a.site === b.site &&
    a.asset === b.asset &&
    a.source === b.source &&
    a.technology === b.technology
  );
}
