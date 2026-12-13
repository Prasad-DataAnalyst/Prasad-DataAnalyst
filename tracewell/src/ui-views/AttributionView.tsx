/**
 * Methane › Attribute (R1, FR-MET-03, SAD decision D-38): the project's measurements that name no
 * site, attributed by their position and the wind to the equipment the locations datasets place.
 * The engine works it out as a job that records nothing, so every role may run it; the view starts
 * it and shows its result, which it keeps while the session lasts. A map draws the equipment, each
 * measurement by what became of it and a line to each of its candidates; the measurements are
 * listed by status; and one picked on the map or in the list shows its candidates, how far each
 * is, where it lies against the wind and whether it counts. The list is the map's table view.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type {
  AttributedRow,
  Attribution,
  AttributionDataset,
  AttributionStatus,
  CandidateWind,
  JobProgress,
  PlacesWindow,
} from '@tw/model';
import {
  engineText,
  formatCount,
  formatList,
  msg,
  useJob,
  useT,
  useWorkbench,
  type CentreViewProps,
  type Translate,
} from '@tw/ui-shell';
import {
  attributionBounds,
  attributionColours,
  equipmentCollection,
  linkCollection,
  measurementCollection,
  pickBox,
  pickedCollection,
  rowKey,
} from './attribution-map';
import { ErrorNote, showCell } from './common';
import { attempt, useProject } from './hooks';
import type { AttributionMapController } from './map-lib';
import { DETAIL_LIMIT, boundsOf, themeColours, type LonLatBox } from './map-style';
import { ROLE_KIND_TEXT } from './MethaneDialogs';
import { tenthFigure } from './reconcile-format';
import { openDialog, useViews, views } from './store';
import { TID } from './testids';

type MapLib = typeof import('./map-lib');

const STATUS_TEXT: Readonly<Record<AttributionStatus, string>> = {
  attributed: msg('Attributed'),
  ambiguous: msg('Ambiguous'),
  unattributed: msg('Unattributed'),
  'not-placed': msg('Not placed'),
};

/** Why a candidate counts or not. */
const WIND_TEXT: Readonly<Record<CandidateWind, string>> = {
  near: msg('Counts: within the near distance'),
  upwind: msg('Counts: upwind'),
  'no-wind': msg('Counts: no wind given'),
  'not-upwind': msg('Ruled out: not upwind'),
};

const STATUSES: readonly AttributionStatus[] = ['attributed', 'ambiguous', 'unattributed', 'not-placed'];

/** The measurements the list shows at a time. */
const PAGE_ROWS = 100;

/** Starts an attribution and keeps its job for the view, which shows it once it is done. */
export async function startAttribute(engine: EngineClient, t: Translate): Promise<void> {
  const project = useWorkbench.getState().project;
  if (project === null) return;
  const handle = await attempt(() => engine.attribute());
  if (handle === null) return;
  useWorkbench.getState().trackJob(handle, t('Attribute'));
  views.set({ attribute: { handle, projectId: project.id, seq: project.auditHead.seq }, attributePick: null });
}

let picks = 0;
/** The pick whose heading last took the focus: each pick moves the focus once. */
let focused = 0;

/** Shows a measurement's candidates; the map moves to it when `move` is true. */
function pickRow(projectId: string, key: string, move: boolean): void {
  views.set({ attributePick: { projectId, key, nonce: ++picks, move } });
}

function progressText(p: JobProgress | null, t: Translate): string {
  if (p === null || p.total === undefined) return t('Reading the datasets…');
  return t('{done} of {total} rows of measurements read…', {
    done: formatCount(Math.min(p.done, p.total)),
    total: formatCount(p.total),
  });
}

export function AttributionView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const settings = project?.methane.attribution ?? null;
  const kept = useViews((s) => s.attribute);
  const mine = kept !== null && project !== null && kept.projectId === project.id ? kept : null;
  const job = useJob<Attribution>(mine?.handle ?? null);
  const running = job.state === 'running';
  const stale = mine !== null && job.result !== null && project !== null && project.auditHead.seq !== mine.seq;
  const keptPick = useViews((s) => s.attributePick);
  const pick = keptPick !== null && project !== null && keptPick.projectId === project.id ? keptPick : null;

  return (
    <div className="tw-view tw-attribute-view" data-testid={TID.attributeView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Attribution')}</strong>
        <span className="tw-view-meta">
          {settings === null
            ? t('measurements that name no site, by their position and the wind; nothing is recorded')
            : t(
                'within {radius} m, {near} m whatever the wind, {tolerance}° either side of the wind; nothing is recorded',
                {
                  radius: tenthFigure(settings.radius),
                  near: tenthFigure(settings.near),
                  tolerance: tenthFigure(settings.windTolerance),
                },
              )}
        </span>
        <span className="tw-toolbar-spacer" />
        <button type="button" data-testid={TID.attributeSettings} onClick={() => openDialog({ kind: 'attribution' })}>
          {t('Settings…')}
        </button>
        {running ? (
          <button type="button" onClick={job.cancel}>
            {t('Cancel')}
          </button>
        ) : null}
        <button
          type="button"
          className="tw-primary"
          data-testid={TID.attributeRun}
          disabled={settings === null || running}
          onClick={() => void startAttribute(engine, t)}
        >
          {running ? t('Attributing…') : t('Attribute')}
        </button>
      </div>
      {settings === null && (
        <p className="tw-empty">
          {t('Set the radius, the near distance and the wind tolerance first, with Settings… above.')}
        </p>
      )}
      {running && (
        <p className="tw-muted" role="status" data-testid={TID.attributeProgress}>
          {progressText(job.progress, t)}
        </p>
      )}
      <ErrorNote error={job.error?.code === 'CANCELLED' ? null : job.error} />
      {stale && (
        <p className="tw-hint" role="note" data-testid={TID.attributeStale}>
          {t('The project has changed since this attribution. Attribute again to include the change.')}
        </p>
      )}
      {job.result !== null && project !== null && (
        <Result
          engine={engine}
          r={job.result}
          pick={pick}
          onPick={(key, move) => pickRow(project.id, key, move)}
          onClose={() => {
            const key = pick?.key;
            views.set({ attributePick: null });
            if (key === undefined) return;
            // The focus goes back to the measurement in the list, if the list shows it.
            document
              .querySelector<HTMLButtonElement>(
                `[data-testid="${TID.attributeRows}"] tr[data-key="${CSS.escape(key)}"] button`,
              )
              ?.focus();
          }}
        />
      )}
    </div>
  );
}

/**
 * A table that scrolls sideways when the view is narrow; it takes the focus so that the keyboard
 * can scroll it (WCAG 2.1.1), as the reconciliation's do.
 */
function Scroller(p: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="tw-table-scroll" role="region" aria-label={p.label} tabIndex={0}>
      {p.children}
    </div>
  );
}

/**
 * The mark the map draws for what became of a measurement, beside its words; an empty space of the
 * same size for one not placed, which the map does not draw, so the words line up.
 */
function StatusMark(p: { status: AttributionStatus }): React.JSX.Element {
  return (
    <svg
      className="tw-attribute-mark"
      data-status={p.status}
      width="14"
      height="14"
      aria-hidden="true"
      focusable="false"
    >
      {p.status === 'attributed' && <circle cx="7" cy="7" r="5" />}
      {p.status === 'ambiguous' && <circle cx="7" cy="7" r="4" />}
      {p.status === 'unattributed' && (
        <>
          <circle cx="7" cy="7" r="4.5" />
          <circle className="tw-attribute-mark-dot" cx="7" cy="7" r="1.8" />
        </>
      )}
    </svg>
  );
}

/** The sites of the candidates that count, nearest first, as the list of an ambiguous measurement. */
function countedSites(row: AttributedRow, t: Translate): string {
  const sites: string[] = [];
  let listed = 0;
  for (const c of row.candidates) {
    if (!c.counted) continue;
    listed++;
    if (!sites.includes(c.site)) sites.push(c.site);
  }
  const list = formatList(sites);
  return row.countedCount > listed ? t('{sites} and more', { sites: list }) : list;
}

/** What became of a measurement, in a sentence. */
function verdict(row: AttributedRow, radius: string, t: Translate): string {
  switch (row.status) {
    case 'attributed': {
      const site = row.site ?? '';
      if (row.source !== null && row.asset !== null)
        return t('Attributed to {source}, a source of the asset {asset} at {site}.', {
          source: row.source,
          asset: row.asset,
          site,
        });
      if (row.source !== null) return t('Attributed to {source}, a source at {site}.', { source: row.source, site });
      if (row.asset !== null) return t('Attributed to the asset {asset} at {site}.', { asset: row.asset, site });
      return t('Attributed to the site {site}.', { site });
    }
    case 'ambiguous':
      return t('Ambiguous: the candidates that count are at {sites}. It is flagged, not given to the nearest.', {
        sites: countedSites(row, t),
      });
    case 'unattributed':
      return row.candidateCount === 0
        ? t('Unattributed: no equipment lies within {radius} m.', { radius })
        : t('Unattributed: the wind rules out every candidate within {radius} m.', { radius });
    case 'not-placed':
      return t('Not placed: the row has no position, so it has no candidates.');
  }
}

interface Pick {
  key: string;
  nonce: number;
  move: boolean;
}

function Result(p: {
  engine: EngineClient;
  r: Attribution;
  pick: Pick | null;
  onPick: (key: string, move: boolean) => void;
  onClose: () => void;
}): React.JSX.Element {
  const { r } = p;
  const byKey = useMemo(() => new Map(r.rows.map((x) => [rowKey(x), x])), [r]);
  const names = useMemo(() => new Map(r.datasets.map((d) => [d.datasetId as string, d.name])), [r]);
  const picked = p.pick === null ? null : (byKey.get(p.pick.key) ?? null);
  return (
    <>
      <Summary r={r} />
      <AttributionMap engine={p.engine} r={r} picked={picked} pick={p.pick} onPick={(key) => p.onPick(key, false)} />
      {picked !== null && p.pick !== null && (
        <Picked
          row={picked}
          r={r}
          dataset={names.get(picked.datasetId) ?? picked.datasetId}
          names={names}
          nonce={p.pick.nonce}
          onClose={p.onClose}
        />
      )}
      <Rows r={r} names={names} picked={p.pick?.key ?? null} onPick={(key) => p.onPick(key, true)} />
      <Datasets datasets={r.datasets} />
    </>
  );
}

function Summary(p: { r: Attribution }): React.JSX.Element {
  const t = useT();
  const { r } = p;
  const c = r.counts;
  return (
    <section aria-label={t('Summary')} data-testid={TID.attributeSummary}>
      <h3 className="tw-prop-subtitle">{t('Summary')}</h3>
      <p>
        {c.rows === 0
          ? t('No measurement without a site was found, so none is attributed.')
          : t(
              '{count, plural, one {# measurement names no site} other {# measurements name no site}}: {attributed} attributed, {ambiguous} ambiguous, {unattributed} unattributed and {notPlaced} not placed.',
              {
                count: c.rows,
                attributed: formatCount(c.attributed),
                ambiguous: formatCount(c.ambiguous),
                unattributed: formatCount(c.unattributed),
                notPlaced: formatCount(c.notPlaced),
              },
            )}{' '}
        {t(
          '{count, plural, =0 {The locations datasets place no equipment.} one {The locations datasets place # site, asset or source.} other {The locations datasets place # sites, assets and sources.}}',
          { count: r.places },
        )}
      </p>
      {r.truncated && (
        <p className="tw-hint">
          {t('The first {count} measurements are drawn and listed; the counts are of them all.', {
            count: formatCount(r.rows.length),
          })}
        </p>
      )}
      <p className="tw-hint">
        {t(
          'A candidate within {near} m counts whatever the wind. One farther out, up to {radius} m, counts when the measurement gives no wind or when it lies within {tolerance}° either side of the direction the wind blew from. A measurement is attributed when the candidates that count belong to one site; when they belong to two or more it is ambiguous, flagged and never given to the nearest.',
          {
            near: tenthFigure(r.settings.near),
            radius: tenthFigure(r.settings.radius),
            tolerance: tenthFigure(r.settings.windTolerance),
          },
        )}
      </p>
      <p className="tw-hint">
        {t(
          'Methane › Reconcile counts a measurement attributed to a site at that site, and leaves out the others, saying why.',
        )}
      </p>
    </section>
  );
}

/** The map: equipment, measurements by status and the lines to their candidates. */
function AttributionMap(p: {
  engine: EngineClient;
  r: Attribution;
  picked: AttributedRow | null;
  pick: Pick | null;
  onPick: (key: string) => void;
}): React.JSX.Element {
  const t = useT();
  const { engine, r } = p;
  const container = useRef<HTMLDivElement>(null);
  const controller = useRef<AttributionMapController | null>(null);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  // What the map last drew, which the data attributes say for the tests.
  const [drawn, setDrawn] = useState<object | null>(null);
  const sent = useRef<object | null>(null);
  const [equipment, setEquipment] = useState<{ r: Attribution; windows: PlacesWindow[] } | null>(null);
  const onPick = useRef(p.onPick);
  useEffect(() => {
    onPick.current = p.onPick;
  });

  useEffect(() => {
    let live = true;
    let made: AttributionMapController | null = null;
    import('./map-lib').then(
      (m: MapLib) => {
        const el = container.current;
        if (!live || el === null) return;
        // The theme's tokens are set on the workbench, so they are read where the map is.
        const style = getComputedStyle(el);
        const read = (n: string) => style.getPropertyValue(n);
        made = m.createAttributionMap(el, themeColours(read), attributionColours(read), {
          pick: (key) => onPick.current(key),
          drawn: () => live && setDrawn(sent.current),
        });
        controller.current = made;
        setReady(true);
      },
      (e: unknown) => live && setFailed(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
      made?.destroy();
      controller.current = null;
    };
  }, []);

  // The equipment the locations datasets place, read as the map places a stage's rows.
  useEffect(() => {
    let live = true;
    const locations = r.datasets.filter((d) => d.kind === 'locations' && d.problem === null);
    Promise.all(
      locations.map((d) =>
        engine.getPlaces({ datasetId: d.datasetId, stage: 'working', limit: DETAIL_LIMIT }).then(
          (w) => w,
          () => null,
        ),
      ),
    ).then(
      (windows) => live && setEquipment({ r, windows: windows.filter((w): w is PlacesWindow => w !== null) }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [engine, r]);

  const data = useMemo(
    () => ({
      measurements: measurementCollection(r.rows),
      links: linkCollection(r.rows),
      bounds: attributionBounds(r.rows),
    }),
    [r],
  );
  const windows = equipment?.r === r ? equipment.windows : null;
  const shown = useMemo(() => ({ ...data, equipment: equipmentCollection(windows ?? []) }), [data, windows]);
  const fitted = useRef<Attribution | null>(null);
  useEffect(() => {
    if (!ready) return;
    let fit: LonLatBox | null = null;
    if (fitted.current !== r) {
      fit = data.bounds ?? (windows === null ? null : equipmentBounds(windows));
      // Without a measurement to show, the map waits for the equipment to fit to.
      if (fit !== null) fitted.current = r;
    }
    sent.current = shown;
    controller.current?.setData(shown, fit);
  }, [ready, r, data, windows, shown]);

  const pickedRow = p.picked;
  const nonce = p.pick?.nonce ?? 0;
  const move = p.pick?.move ?? false;
  useEffect(() => {
    if (!ready) return;
    controller.current?.setPicked(
      pickedRow === null ? null : rowKey(pickedRow),
      pickedCollection(pickedRow, r.settings),
      pickedRow !== null && move ? pickBox(pickedRow, r.settings) : null,
    );
  }, [ready, pickedRow, nonce, move, r]);

  const truncated = (windows ?? []).filter((w) => w.truncated);
  return (
    <section aria-label={t('Map')} className="tw-attribute-map-part">
      <h3 className="tw-prop-subtitle">{t('Map')}</h3>
      <Legend />
      {failed !== null && (
        <div className="tw-error-note" role="alert">
          <strong>{failed}</strong>
        </div>
      )}
      {/* A map is not mirrored in a right-to-left language: east stays on the right (UI-09). */}
      <div
        ref={container}
        dir="ltr"
        className="tw-attribute-canvas"
        data-testid={TID.attributeMap}
        data-ready={ready && drawn === shown ? 'true' : 'false'}
        data-measurements={data.measurements.features.length}
        data-links={data.links.features.length}
        data-equipment={windows === null ? '' : windows.reduce((n, w) => n + w.features.length, 0)}
        data-picked={pickedRow === null ? '' : rowKey(pickedRow)}
        role="region"
        aria-label={t('Map of the attribution')}
      />
      <p className="tw-hint" data-testid={TID.attributeMapNote}>
        {t(
          'A measurement clicked on the map, or picked in the list below, shows its candidates. The list holds everything the map draws.',
        )}
        {truncated.map((w) => (
          <span key={w.datasetId}>
            {' '}
            {t('Only the first {count} rows of {dataset} are drawn.', {
              count: formatCount(w.features.length),
              dataset: r.datasets.find((d) => d.datasetId === w.datasetId)?.name ?? w.datasetId,
            })}
          </span>
        ))}
      </p>
    </section>
  );
}

function equipmentBounds(windows: readonly PlacesWindow[]): LonLatBox | null {
  let box: LonLatBox | null = null;
  for (const w of windows) {
    const b = boundsOf(w);
    if (b === null) continue;
    box =
      box === null
        ? b
        : [Math.min(box[0], b[0]), Math.min(box[1], b[1]), Math.max(box[2], b[2]), Math.max(box[3], b[3])];
  }
  return box;
}

/** What each mark of the map means, drawn as the map draws it. */
function Legend(): React.JSX.Element {
  const t = useT();
  return (
    <ul className="tw-attribute-legend" aria-label={t('Legend of the map')} data-testid={TID.attributeLegend}>
      <li>
        <svg className="tw-attribute-equipment" width="14" height="14" aria-hidden="true" focusable="false">
          <rect x="2" y="2" width="10" height="10" />
        </svg>
        {t('Equipment')}
      </li>
      {(['attributed', 'ambiguous', 'unattributed'] as const).map((s) => (
        <li key={s}>
          <StatusMark status={s} />
          {t(STATUS_TEXT[s])}
        </li>
      ))}
      <li>
        <svg className="tw-attribute-link" width="24" height="14" aria-hidden="true" focusable="false">
          <line x1="1" y1="7" x2="23" y2="7" />
        </svg>
        {t('A candidate that counts')}
      </li>
      <li>
        <svg
          className="tw-attribute-link"
          data-counted="false"
          width="24"
          height="14"
          aria-hidden="true"
          focusable="false"
        >
          <line x1="1" y1="7" x2="23" y2="7" />
        </svg>
        {t('A candidate the wind rules out')}
      </li>
      <li>
        <svg className="tw-attribute-upwind" width="18" height="14" aria-hidden="true" focusable="false">
          <path d="M9 13 L3 2 A11 11 0 0 1 15 2 Z" />
        </svg>
        {t('Upwind of the picked measurement, within the radius')}
      </li>
    </ul>
  );
}

/** A measurement's candidates: how far each is, where it lies against the wind and whether it counts. */
function Picked(p: {
  row: AttributedRow;
  r: Attribution;
  dataset: string;
  names: ReadonlyMap<string, string>;
  nonce: number;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const { row, r } = p;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (p.nonce <= focused) return;
    focused = p.nonce;
    heading.current?.scrollIntoView({ block: 'nearest' });
    heading.current?.focus({ preventScroll: true });
  }, [p.nonce]);
  const title = t('Row {row} of {dataset}', { row: formatCount(row.rowId + 1), dataset: p.dataset });
  const radius = tenthFigure(r.settings.radius);
  return (
    <section
      className="tw-attribute-picked"
      aria-label={title}
      data-testid={TID.attributePicked}
      data-key={rowKey(row)}
      data-status={row.status}
    >
      <div className="tw-reconcile-site-head">
        <h3 ref={heading} tabIndex={-1} className="tw-prop-subtitle">
          {title}
        </h3>
        <button type="button" onClick={() => showCell(row.datasetId, row.rowId, null)}>
          {t('Show in the grid')}
        </button>
        <button type="button" data-testid={TID.attributePickedClose} onClick={p.onClose}>
          {t('Close')}
        </button>
      </div>
      <p data-testid={TID.attributeVerdict}>
        <span className="tw-attribute-status">
          <StatusMark status={row.status} />
          <strong>{t(STATUS_TEXT[row.status])}</strong>
        </span>{' '}
        {verdict(row, radius, t)}
      </p>
      {row.status !== 'not-placed' && (
        <p className="tw-hint">
          {row.windFrom === null
            ? t('The row gives no wind direction from 0 to 360°, so every candidate within {radius} m counts.', {
                radius,
              })
            : t(
                'The wind blew from {direction}°, so a candidate beyond {near} m counts only within {tolerance}° either side of that direction.',
                {
                  direction: tenthFigure(row.windFrom),
                  near: tenthFigure(r.settings.near),
                  tolerance: tenthFigure(r.settings.windTolerance),
                },
              )}{' '}
          {t(
            '{count, plural, =0 {No candidate lies within the radius.} one {# candidate lies within the radius, and {counted, plural, =0 {it does not count} other {it counts}}.} other {# candidates lie within the radius, and {counted, plural, =0 {none counts} one {# counts} other {# count}}.}}',
            { count: row.candidateCount, counted: row.countedCount },
          )}
          {row.candidateCount > row.candidates.length &&
            ` ${t('The nearest {count} are listed.', { count: formatCount(row.candidates.length) })}`}
        </p>
      )}
      {row.candidates.length > 0 && (
        <Scroller label={t('Table of the candidates')}>
          <table className="tw-table" data-testid={TID.attributeCandidates} aria-label={t('Candidates')}>
            <thead>
              <tr>
                <th scope="col">{t('Site')}</th>
                <th scope="col">{t('Asset')}</th>
                <th scope="col">{t('Source')}</th>
                <th scope="col" className="tw-num">
                  {t('Distance, m')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Bearing, °')}
                </th>
                <th scope="col" className="tw-num">
                  {t('Off the wind, °')}
                </th>
                <th scope="col">{t('Counts?')}</th>
                <th scope="col">{t('Locations row')}</th>
              </tr>
            </thead>
            <tbody>
              {row.candidates.map((c, k) => {
                const dataset = p.names.get(c.datasetId) ?? c.datasetId;
                const n = formatCount(c.rowId + 1);
                return (
                  <tr key={k} data-site={c.site} data-wind={c.wind} data-counted={c.counted}>
                    <th scope="row">{c.site}</th>
                    <td>{c.asset ?? ''}</td>
                    <td>{c.source ?? ''}</td>
                    <td className="tw-num">{tenthFigure(c.distance)}</td>
                    <td className="tw-num">{c.bearing === null ? '' : tenthFigure(c.bearing)}</td>
                    <td className="tw-num">{c.offWind === null ? '' : tenthFigure(c.offWind)}</td>
                    <td>{t(WIND_TEXT[c.wind])}</td>
                    <td>
                      <button
                        type="button"
                        className="tw-link"
                        aria-label={t('Go to row {row} of {dataset}', { row: n, dataset })}
                        onClick={() => showCell(c.datasetId, c.rowId, null)}
                      >
                        {t('{dataset}, row {row}', { dataset, row: n })}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Scroller>
      )}
    </section>
  );
}

type Filter = AttributionStatus | 'all';

/** The measurements that name no site, by status, a page at a time: the map's table view. */
function Rows(p: {
  r: Attribution;
  names: ReadonlyMap<string, string>;
  picked: string | null;
  onPick: (key: string) => void;
}): React.JSX.Element {
  const t = useT();
  const { r } = p;
  const [view, setView] = useState<{ r: Attribution; filter: Filter; page: number }>({ r, filter: 'all', page: 0 });
  // A new result starts again from the first page of all.
  const current = view.r === r ? view : { r, filter: 'all' as Filter, page: 0 };
  const counts = useMemo(() => {
    const n: Record<AttributionStatus, number> = { attributed: 0, ambiguous: 0, unattributed: 0, 'not-placed': 0 };
    for (const x of r.rows) n[x.status]++;
    return n;
  }, [r]);
  const shown = useMemo(
    () => (current.filter === 'all' ? r.rows : r.rows.filter((x) => x.status === current.filter)),
    [r, current.filter],
  );
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_ROWS));
  const page = Math.min(current.page, pages - 1);
  const first = page * PAGE_ROWS;
  const rows = shown.slice(first, first + PAGE_ROWS);
  const filters: Filter[] = ['all', ...STATUSES];
  return (
    <section aria-label={t('Measurements that name no site')}>
      <h3 className="tw-prop-subtitle">{t('Measurements that name no site')}</h3>
      {r.rows.length === 0 ? (
        <p className="tw-muted">{t('There is no measurement to list.')}</p>
      ) : (
        <>
          <div className="tw-segmented" role="radiogroup" aria-label={t('Show')} data-testid={TID.attributeFilter}>
            {filters.map((f) => (
              <button
                key={f}
                type="button"
                role="radio"
                data-filter={f}
                aria-checked={current.filter === f}
                className={current.filter === f ? 'tw-seg-on' : ''}
                onClick={() => setView({ r, filter: f, page: 0 })}
              >
                {t('{status} ({count})', {
                  status: f === 'all' ? t('All') : t(STATUS_TEXT[f]),
                  count: formatCount(f === 'all' ? r.rows.length : counts[f]),
                })}
              </button>
            ))}
          </div>
          {rows.length === 0 ? (
            <p className="tw-muted">{t('No measurement listed has this status.')}</p>
          ) : (
            <Scroller label={t('Table of the measurements that name no site')}>
              <table
                className="tw-table"
                data-testid={TID.attributeRows}
                aria-label={t('Measurements that name no site')}
              >
                <thead>
                  <tr>
                    <th scope="col">{t('Measurement')}</th>
                    <th scope="col">{t('Status')}</th>
                    <th scope="col">{t('Site')}</th>
                    <th scope="col">{t('Asset')}</th>
                    <th scope="col">{t('Source')}</th>
                    <th scope="col" className="tw-num">
                      {t('Wind from, °')}
                    </th>
                    <th scope="col" className="tw-num">
                      {t('Candidates counting')}
                    </th>
                    <th scope="col" className="tw-num">
                      {t('Nearest, m')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((x) => {
                    const key = rowKey(x);
                    const dataset = p.names.get(x.datasetId) ?? x.datasetId;
                    const n = formatCount(x.rowId + 1);
                    const nearest = x.candidates[0];
                    return (
                      <tr key={key} data-key={key} data-status={x.status}>
                        <th scope="row">
                          <button
                            type="button"
                            className="tw-link"
                            aria-label={t('Show the candidates of row {row} of {dataset}', { row: n, dataset })}
                            aria-current={p.picked === key ? 'true' : undefined}
                            onClick={() => p.onPick(key)}
                          >
                            {t('{dataset}, row {row}', { dataset, row: n })}
                          </button>
                        </th>
                        <td>
                          <span className="tw-attribute-status">
                            <StatusMark status={x.status} />
                            {t(STATUS_TEXT[x.status])}
                          </span>
                        </td>
                        <td>{x.status === 'ambiguous' ? countedSites(x, t) : (x.site ?? '')}</td>
                        <td>{x.asset ?? ''}</td>
                        <td>{x.source ?? ''}</td>
                        <td className="tw-num">{x.windFrom === null ? '' : tenthFigure(x.windFrom)}</td>
                        <td className="tw-num">
                          {x.status === 'not-placed'
                            ? ''
                            : t('{counted} of {count}', {
                                counted: formatCount(x.countedCount),
                                count: formatCount(x.candidateCount),
                              })}
                        </td>
                        <td className="tw-num">{nearest === undefined ? '' : tenthFigure(nearest.distance)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Scroller>
          )}
          {pages > 1 && (
            <div className="tw-attribute-pager" data-testid={TID.attributePager}>
              <button
                type="button"
                disabled={page === 0}
                onClick={() => setView({ r, filter: current.filter, page: page - 1 })}
              >
                {t('Previous')}
              </button>
              <span aria-live="polite">
                {t('{from} to {to} of {count}', {
                  from: formatCount(first + 1),
                  to: formatCount(first + rows.length),
                  count: formatCount(shown.length),
                })}
              </span>
              <button
                type="button"
                disabled={page >= pages - 1}
                onClick={() => setView({ r, filter: current.filter, page: page + 1 })}
              >
                {t('Next')}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/** What became of each dataset's rows, in words. */
function datasetText(d: AttributionDataset, t: Translate): string {
  const parts: string[] = [];
  const count = (n: number, text: string) => {
    if (n > 0) parts.push(t(text, { count: n }));
  };
  if (d.kind === 'locations') {
    count(d.places, msg('{count, plural, one {# row places equipment} other {# rows place equipment}}'));
    count(d.noName, msg('{count, plural, one {# row names no site} other {# rows name no site}}'));
    count(
      d.noPosition,
      msg('{count, plural, one {# names a site but has no position} other {# name a site but have no position}}'),
    );
  } else {
    count(d.named, msg('{count, plural, one {# row names its site} other {# rows name their site}}'));
    const unnamed = d.attributed + d.ambiguous + d.unattributed + d.noPosition;
    if (unnamed > 0) {
      parts.push(
        t(
          '{count, plural, one {# names no site} other {# name no site}}: {attributed} attributed, {ambiguous} ambiguous, {unattributed} unattributed and {notPlaced} not placed',
          {
            count: unnamed,
            attributed: formatCount(d.attributed),
            ambiguous: formatCount(d.ambiguous),
            unattributed: formatCount(d.unattributed),
            notPlaced: formatCount(d.noPosition),
          },
        ),
      );
    }
    count(
      d.invalidWind,
      msg(
        '{count, plural, one {# wind direction not from 0 to 360°, read as none} other {# wind directions not from 0 to 360°, read as none}}',
      ),
    );
  }
  return parts.join('; ');
}

function Datasets(p: { datasets: readonly AttributionDataset[] }): React.JSX.Element {
  const t = useT();
  return (
    <section aria-label={t('Datasets read')}>
      <h3 className="tw-prop-subtitle">{t('Datasets read')}</h3>
      {p.datasets.length === 0 ? (
        <p className="tw-muted">
          {t('No dataset has a locations or a measurements role. Give one a role with Methane › Dataset role….')}
        </p>
      ) : (
        <Scroller label={t('Table of the datasets read')}>
          <table className="tw-table" data-testid={TID.attributeDatasets} aria-label={t('Datasets read')}>
            <thead>
              <tr>
                <th scope="col">{t('Dataset')}</th>
                <th scope="col">{t('Methane role')}</th>
                <th scope="col" className="tw-num">
                  {t('Rows')}
                </th>
                <th scope="col">{t('What became of its rows')}</th>
              </tr>
            </thead>
            <tbody>
              {p.datasets.map((d) => (
                <tr key={d.datasetId} data-dataset={d.datasetId} data-kind={d.kind}>
                  <th scope="row">{d.name}</th>
                  <td>{t(ROLE_KIND_TEXT[d.kind])}</td>
                  <td className="tw-num">{formatCount(d.rows)}</td>
                  <td className="tw-attribute-became">
                    {datasetText(d, t)}
                    {d.problem !== null && (
                      <span className="tw-attribute-problem">{engineText(d.problem, d.problemText, t)}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroller>
      )}
    </section>
  );
}
