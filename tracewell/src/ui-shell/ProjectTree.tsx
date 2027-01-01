/**
 * ARIA tree of the project: Sources, Datasets (each with its Steps, grouped by the sites and assets
 * they are placed at, FR-PRJ-05) and Exports. Up/Down move,
 * Right expands or enters a group, Left collapses or returns to the parent (the other way round in
 * a right-to-left language, as the eye sees them), Enter selects.
 */
import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { DatasetSummary, ProjectSummary, ResampleInterval } from '@tw/model';
import { localeInfo, msg, type Translate } from './i18n';
import { placeGroups } from './places';
import { useDirection, useT, useWorkbench } from './store';
import type { Selection } from './types';

interface Node {
  id: string;
  label: string;
  level: number;
  parent: string | null;
  group: boolean;
  selection?: Selection;
  detail?: string;
  /** The label is the user's own text (a file, dataset or package name), laid out in its own direction. */
  data?: boolean;
}

function buildNodes(p: ProjectSummary, t: Translate, locale: string): Node[] {
  const nodes: Node[] = [];
  nodes.push({
    id: 'g:sources',
    label: t('Sources ({count})', { count: p.originals.length }),
    level: 1,
    parent: null,
    group: true,
  });
  for (const o of p.originals) {
    nodes.push({
      id: `src:${o.fileId}`,
      label: o.name,
      data: true,
      detail: t('SHA-256 {digest}…', { digest: o.fileId.slice(0, 12) }),
      level: 2,
      parent: 'g:sources',
      group: false,
      selection: { kind: 'source', fileId: o.fileId },
    });
  }
  nodes.push({
    id: 'g:datasets',
    label: t('Datasets ({count})', { count: p.datasets.length }),
    level: 1,
    parent: null,
    group: true,
  });
  const dataset = (d: DatasetSummary, level: number, parent: string) => {
    const id = `ds:${d.id}`;
    nodes.push({
      id,
      label: d.name,
      data: true,
      detail: t('{count, plural, one {# row} other {# rows}}', { count: d.outputRowCount }),
      level,
      parent,
      group: d.steps.length > 0,
      selection: { kind: 'dataset', datasetId: d.id },
    });
    for (const s of d.steps) {
      nodes.push({
        id: `step:${d.id}:${s.id}`,
        label: stepLabel(s, t),
        level: level + 1,
        parent: id,
        group: false,
        selection: { kind: 'step', datasetId: d.id, stepId: s.id },
      });
    }
  };
  const { sites, unplaced } = placeGroups(p.datasets, locale);
  for (const site of sites) {
    const siteId = `site:${site.site}`;
    nodes.push({
      id: siteId,
      label: site.site,
      data: true,
      detail: t('{count, plural, one {Site, # dataset} other {Site, # datasets}}', { count: site.count }),
      level: 2,
      parent: 'g:datasets',
      group: true,
    });
    for (const asset of site.assets) {
      const assetId = `asset:${JSON.stringify([site.site, asset.asset])}`;
      nodes.push({
        id: assetId,
        label: asset.asset,
        data: true,
        detail: t('{count, plural, one {Asset, # dataset} other {Asset, # datasets}}', {
          count: asset.datasets.length,
        }),
        level: 3,
        parent: siteId,
        group: true,
      });
      for (const d of asset.datasets) dataset(d, 4, assetId);
    }
    for (const d of site.datasets) dataset(d, 3, siteId);
  }
  for (const d of unplaced) dataset(d, 2, 'g:datasets');
  nodes.push({
    id: 'g:exports',
    label: t('Exports ({count})', { count: p.exports.length }),
    level: 1,
    parent: null,
    group: true,
  });
  for (const e of p.exports) {
    nodes.push({
      id: `exp:${e.exportId}`,
      label: e.packageName,
      data: true,
      detail: e.ok ? t('validated') : t('failed validation'),
      level: 2,
      parent: 'g:exports',
      group: false,
      selection: { kind: 'export', exportId: e.exportId },
    });
  }
  return nodes;
}

/** A resample's interval as its label names it, translated where it is shown. */
const INTERVAL_TEXT: Readonly<Record<ResampleInterval, string>> = {
  hour: msg('hour'),
  day: msg('day'),
  week: msg('week'),
  month: msg('month'),
  quarter: msg('quarter'),
  year: msg('year'),
};

function stepLabel(s: ProjectSummary['datasets'][number]['steps'][number], t: Translate): string {
  switch (s.kind) {
    case 'convert_unit':
      return t('Convert {column} to {unit}', { column: s.columnId, unit: s.toUnit });
    case 'transform_crs':
      return t('Transform coordinates to {crs}', { crs: s.toCrs });
    case 'filter':
      return s.label ?? t('Filter rows');
    case 'select_columns':
      return t('{count, plural, one {Keep # column} other {Keep # columns}}', { count: s.columnIds.length });
    case 'resample':
      return t('Resample by {interval}', { interval: t(INTERVAL_TEXT[s.interval]) });
    case 'calculate':
      return t('Calculate {column}', { column: s.name });
    case 'join':
      return t('Join {columns}', { columns: s.columns.map((c) => c.name).join(', ') });
    case 'local_time':
      return t('Read local times in {zone}', { zone: s.zone });
    case 'gas_properties':
    case 'lng_energy':
    case 'boil_off':
    case 'cargo_emissions':
      return t('Calculate {columns}', { columns: s.columns.map((c) => c.name).join(', ') });
  }
}

function sameSelection(a: Selection | undefined, b: Selection): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

export function ProjectTree(p: {
  project: ProjectSummary | null;
  selection: Selection;
  onSelect(s: Selection): void;
}): React.JSX.Element {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [focusId, setFocusId] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLLIElement>());
  const t = useT();
  // Names sort as the language's own texts do, numbers by value (decision D-30).
  const locale = useWorkbench((s) => localeInfo(s.locale).formats);
  const [opens, closes] = useDirection() === 'rtl' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowRight', 'ArrowLeft'];
  const nodes = useMemo(() => (p.project === null ? [] : buildNodes(p.project, t, locale)), [p.project, t, locale]);

  const visible = nodes.filter((n) => {
    for (let parent = n.parent; parent !== null; parent = nodes.find((x) => x.id === parent)?.parent ?? null) {
      if (collapsed.has(parent)) return false;
    }
    return true;
  });

  if (p.project === null) {
    return (
      <div className="tw-empty" role="note">
        {t('No project open. Use File › New project or File › Import file to start.')}
      </div>
    );
  }

  const current = visible.find((n) => n.id === focusId) ?? visible[0];
  const focus = (n: Node | undefined) => {
    if (n === undefined) return;
    setFocusId(n.id);
    refs.current.get(n.id)?.focus();
  };
  const toggle = (id: string, open: boolean) =>
    setCollapsed((s) => {
      const next = new Set(s);
      if (open) next.delete(id);
      else next.add(id);
      return next;
    });

  const onKey = (n: Node) => (e: KeyboardEvent) => {
    const i = visible.indexOf(n);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focus(visible[i + 1]);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focus(visible[i - 1]);
    } else if (e.key === opens && n.group) {
      e.preventDefault();
      if (collapsed.has(n.id)) toggle(n.id, true);
      else focus(visible[i + 1]);
    } else if (e.key === closes) {
      e.preventDefault();
      if (n.group && !collapsed.has(n.id)) toggle(n.id, false);
      else focus(visible.find((x) => x.id === n.parent));
    } else if ((e.key === 'Enter' || e.key === ' ') && n.selection !== undefined) {
      e.preventDefault();
      p.onSelect(n.selection);
    }
  };

  return (
    <ul role="tree" aria-label={t('Project')} className="tw-tree">
      {visible.map((n) => (
        <li
          key={n.id}
          ref={(el) => {
            if (el === null) refs.current.delete(n.id);
            else refs.current.set(n.id, el);
          }}
          role="treeitem"
          aria-level={n.level}
          aria-expanded={n.group ? !collapsed.has(n.id) : undefined}
          aria-selected={sameSelection(n.selection, p.selection)}
          tabIndex={n === current ? 0 : -1}
          className={`tw-tree-item tw-level-${n.level}`}
          onKeyDown={onKey(n)}
          onClick={() => {
            setFocusId(n.id);
            if (n.selection !== undefined) p.onSelect(n.selection);
            else if (n.group) toggle(n.id, collapsed.has(n.id));
          }}
        >
          <span className="tw-tree-label" dir={n.data === true ? 'auto' : undefined}>
            {n.label}
          </span>
          {n.detail !== undefined && <span className="tw-tree-detail">{n.detail}</span>}
        </li>
      ))}
    </ul>
  );
}
