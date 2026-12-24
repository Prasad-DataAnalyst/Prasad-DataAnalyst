/** Always-visible facts: offline state, save state, rules, units, conventions, rows and assumptions. */
import {
  conventionsText,
  effectiveConventions,
  type Conventions,
  type DatasetId,
  type ProjectSummary,
  type UserProfile,
} from '@tw/model';
import { t as translateNow, type Translate } from './i18n';
import { ROLE_NAMES } from './profiles';
import { useT } from './store';

export function savedText(p: ProjectSummary | null, t: Translate = translateNow): string {
  if (p === null) return t('No project');
  if (p.readOnly) return t('Read-only');
  if (p.dirty || p.lastSavedAt === null) return t('Unsaved');
  return t('Saved {time} UTC', { time: p.lastSavedAt.slice(11, 16) });
}

const CONDITIONS_SHORT: Readonly<Record<string, string>> = {
  'std-60F-14.696psia': '60 °F / 14.696 psia',
  'std-15C-101.325kPa': '15 °C / 101.325 kPa',
  'std-0C-101.325kPa': '0 °C / 101.325 kPa',
  'std-20C-101.325kPa': '20 °C / 101.325 kPa',
};

/** The conventions in a few words for the status bar; the full text is its tooltip. */
export function conventionsShort(c: Conventions | undefined, t: Translate = translateNow): string {
  if (c === undefined) return t('not set');
  const parts = [
    c.standardConditions === null ? null : (CONDITIONS_SHORT[c.standardConditions] ?? c.standardConditions),
    c.energyUnit,
    c.combustionTemperature === null ? null : t('combustion {degrees} °C', { degrees: c.combustionTemperature }),
    c.meteringTemperature === null ? null : t('metering {degrees} °C', { degrees: c.meteringTemperature }),
    c.tonneToEnergy === null ? null : `${c.tonneToEnergy.factor} ${c.tonneToEnergy.unit}`,
  ].filter((x) => x !== null);
  return parts.length === 0 ? t('not set') : parts.join(' · ');
}

/** A rule-pack as the status bar names it: the built-in ones without their `tracewell.` prefix. */
function packName(r: { id: string; version: string }): string {
  return `${r.id.replace(/^tracewell\./, '')} ${r.version}`;
}

/**
 * The rule-packs for the status bar: those the project's check runs run, its releases of the
 * built-in packs (SAD decision D-47) and then the installed ones.
 */
export function rulesShort(p: ProjectSummary | null, t: Translate = translateNow): string {
  if (p === null) return t('built-in');
  return [...p.builtinPacks, ...p.installedPacks].map(packName).join(', ');
}

/** Who signed each installed rule-pack, and the later built-in releases, for the status bar's tooltip. */
export function installedPacksText(p: ProjectSummary | null, t: Translate = translateNow): string | undefined {
  const lines = (p?.installedPacks ?? []).map((i) =>
    t('{pack} {version}: {title}, {count, plural, one {# rule} other {# rules}}, signed by {publisher} (key {key})', {
      pack: i.id,
      version: i.version,
      title: i.title,
      count: i.rules,
      publisher: i.publisher,
      key: i.keyId,
    }),
  );
  const newer = p?.newerBuiltinPacks ?? [];
  if (newer.length > 0) {
    lines.push(
      t('Newer releases this version carries: {packs}. Data › Update built-in rule-packs… moves the project to them.', {
        packs: newer.map(packName).join(', '),
      }),
    );
  }
  return lines.length === 0 ? undefined : lines.join('\n');
}

export function StatusBar(p: {
  project: ProjectSummary | null;
  user: UserProfile | null;
  edition: 'lite' | 'desktop';
  /** The dataset in front of the user, whose conventions the bar shows (FR-CNV-02). */
  datasetId?: DatasetId | null;
}): React.JSX.Element {
  const t = useT();
  const project = p.project;
  const contract = project?.datasets.find((d) => d.id === p.datasetId)?.contract ?? null;
  const conventions =
    project === null ? undefined : effectiveConventions(project.conventions, project.contracts, contract);
  const rows = project?.datasets.reduce((n, d) => n + d.outputRowCount, 0) ?? 0;
  const assumed = project?.datasets.reduce((n, d) => n + d.assumptions, 0) ?? 0;
  const user = project?.user ?? p.user;
  const short = conventionsShort(conventions, t);
  return (
    <footer role="status" aria-label={t('Status')} className="tw-statusbar">
      <span className="tw-offline">
        <span className="tw-dot-ok" aria-hidden="true" /> {t('Offline')}
      </span>
      <span>{savedText(project, t)}</span>
      {user !== null && (
        <span data-testid="tw-status-user">
          {t('{name} · {role}', { name: user.name, role: t(ROLE_NAMES[user.role]) })}
        </span>
      )}
      <span data-testid="tw-status-rules" title={installedPacksText(project, t)}>
        {(project?.newerBuiltinPacks.length ?? 0) > 0
          ? t('Rules {packs} (newer releases available)', { packs: rulesShort(project, t) })
          : t('Rules {packs}', { packs: rulesShort(project, t) })}
      </span>
      <span>{t('Units {system}', { system: project?.unitSystem ?? 'SI' })}</span>
      <span
        data-testid="tw-status-conventions"
        title={conventions === undefined ? undefined : (conventionsText(conventions) ?? undefined)}
      >
        {contract === null
          ? t('Conventions: {conventions}', { conventions: short })
          : t('Conventions ({contract}): {conventions}', { contract, conventions: short })}
      </span>
      <span>{t('{count, plural, one {# row} other {# rows}}', { count: rows })}</span>
      <span>{t('{count} assumed', { count: assumed })}</span>
      <span className="tw-status-edition">{p.edition === 'lite' ? t('Lite edition') : t('Desktop edition')}</span>
    </footer>
  );
}
