/**
 * The Methane › Dataset role… form (FR-MET-02, SAD decision D-35): the fields as the dialog holds
 * them, the columns it offers for each part of a role and the role the fields make. The engines
 * check the role; the form only offers what can pass.
 */
import {
  METHANE_ROLE_COLUMNS,
  type ColumnId,
  type ColumnSchema,
  type MethaneRole,
  type MethaneRoleColumn,
  type MethaneRoleKind,
} from '@tw/model';

export interface RoleFields {
  kind: MethaneRoleKind | '';
  site: ColumnId | '';
  asset: ColumnId | '';
  source: ColumnId | '';
  rate: ColumnId | '';
  uncertainty: ColumnId | '';
  time: ColumnId | '';
  hours: ColumnId | '';
  wind: ColumnId | '';
  technology: string;
}

/** The parts of a role each kind has, in the order the dialog shows them. */
export const ROLE_PARTS: Readonly<Record<MethaneRoleKind, readonly MethaneRoleColumn[]>> = Object.freeze({
  inventory: ['site', 'asset', 'source', 'rate', 'uncertainty'],
  locations: ['site', 'asset', 'source'],
  measurements: ['site', 'asset', 'source', 'rate', 'uncertainty', 'time', 'wind'],
  operations: ['site', 'hours', 'time'],
});

const numeric = (c: ColumnSchema) => c.type.value === 'integer' || c.type.value === 'number';

/** Whether a column can be the part of a role of a kind: its type and, for numbers, its unit. */
export function fitsPart(c: ColumnSchema, part: MethaneRoleColumn, kind: MethaneRoleKind): boolean {
  const unit = c.unit.value;
  switch (part) {
    case 'site':
    case 'asset':
    case 'source':
      return c.type.value === 'string' || c.type.value === 'integer';
    case 'rate':
      return (
        numeric(c) && unit !== null && (c.quantity === 'mass_rate' || (kind === 'inventory' && c.quantity === 'mass'))
      );
    case 'uncertainty':
      return numeric(c) && (unit === null || unit === '%');
    case 'time':
      return c.type.value === 'date' || c.type.value === 'datetime';
    case 'hours':
      return numeric(c) && (unit === null || c.quantity === 'time');
    case 'wind':
      // Degrees, from a column with no unit: the unit registry has no unit of angle.
      return numeric(c) && unit === null;
  }
}

/**
 * The columns a part of a role can name: the dataset's own columns (none a step made) that fit it,
 * and the one the role names for it now, whatever it is.
 */
export function partColumns(
  columns: readonly ColumnSchema[],
  part: MethaneRoleColumn,
  kind: MethaneRoleKind,
  role: MethaneRole | null,
): ColumnSchema[] {
  const named = role?.[part] ?? null;
  return columns.filter((c) => c.derivedFrom === undefined && (fitsPart(c, part, kind) || c.id === named));
}

/** The words that suggest a column is a part of a role, for a dataset with none. */
const GUESS_WORDS: Readonly<Record<MethaneRoleColumn, readonly string[]>> = {
  site: ['site'],
  asset: ['asset'],
  source: ['source'],
  rate: ['rate', 'emission'],
  uncertainty: ['uncert'],
  time: ['time', 'date'],
  hours: ['hour'],
  wind: ['direction', 'wind_dir', 'wind dir', 'winddir', 'wind-dir'],
};

/** The parts whose type and unit say enough that the first column that fits is a good guess. */
const GUESS_ANY: ReadonlySet<MethaneRoleColumn> = new Set(['rate', 'time']);

/**
 * The form for a dataset's role; for a dataset with none, the first columns whose names suggest
 * each part and that fit it, each column at most once.
 */
export function roleFields(role: MethaneRole | null, columns: readonly ColumnSchema[]): RoleFields {
  if (role !== null) {
    return {
      kind: role.kind,
      site: role.site ?? '',
      asset: role.asset ?? '',
      source: role.source ?? '',
      rate: role.rate ?? '',
      uncertainty: role.uncertainty ?? '',
      time: role.time ?? '',
      hours: role.hours ?? '',
      wind: role.wind ?? '',
      technology: role.technology ?? '',
    };
  }
  const taken = new Set<ColumnId>();
  const guess = (part: MethaneRoleColumn): ColumnId | '' => {
    const fitting = columns.filter(
      (x) => x.derivedFrom === undefined && !taken.has(x.id) && fitsPart(x, part, 'measurements'),
    );
    const c =
      fitting.find((x) => GUESS_WORDS[part].some((w) => x.name.toLowerCase().includes(w))) ??
      (GUESS_ANY.has(part) ? fitting[0] : undefined);
    if (c === undefined) return '';
    taken.add(c.id);
    return c.id;
  };
  const fields: RoleFields = {
    kind: '',
    site: '',
    asset: '',
    source: '',
    rate: '',
    uncertainty: '',
    time: '',
    hours: '',
    wind: '',
    technology: '',
  };
  for (const part of METHANE_ROLE_COLUMNS) fields[part] = guess(part);
  return fields;
}

/**
 * The role the form makes, or null for no methane role. Only the parts the kind has are kept, an
 * uncertainty only with a rate, and a technology only for measurements.
 */
export function roleFromFields(f: RoleFields): MethaneRole | null {
  if (f.kind === '') return null;
  const parts = ROLE_PARTS[f.kind];
  const column = (part: MethaneRoleColumn) => (parts.includes(part) && f[part] !== '' ? f[part] : null);
  const rate = column('rate');
  return {
    kind: f.kind,
    site: column('site'),
    asset: column('asset'),
    source: column('source'),
    rate,
    uncertainty: rate === null ? null : column('uncertainty'),
    time: column('time'),
    hours: column('hours'),
    wind: column('wind'),
    technology: f.kind === 'measurements' && f.technology !== '' ? f.technology : null,
  };
}

/** Whether two roles are the same, member by member. */
export function sameRole(a: MethaneRole | null, b: MethaneRole | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.technology === b.technology && METHANE_ROLE_COLUMNS.every((k) => a[k] === b[k]);
}
