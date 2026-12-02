/**
 * The comparison view (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two
 * periods side by side. The engine counts every difference, lists the first ones and says why where
 * the project knows; the view only asks and shows. Comparing records nothing, so every role may.
 */
import { useEffect, useState } from 'react';
import type { CellValue, Comparison, CompareSide, DatasetId, TableSchema } from '@tw/model';
import { formatCount, useWorkbench, type CentreViewProps, useT } from '@tw/ui-shell';
import { attempt, datasetFor, useProject } from './hooks';
import { TID } from './testids';

interface SideForm {
  datasetId: DatasetId | null;
  stage: 'working' | 'output';
  from: string;
  to: string;
}

/** The instant a day starts, and the instant after a day ends, as the engine takes them. */
function dayStart(day: string): string {
  return `${day}T00:00:00.000Z`;
}

function dayAfter(day: string): string {
  const d = new Date(`${day}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

function cellText(v: CellValue): string {
  if (v === null) return '';
  if (typeof v === 'object') {
    if ('date' in v) return v.date;
    if ('datetime' in v) return v.datetime.replace('T', ' ').replace('.000Z', ' UTC');
    return 'geometry';
  }
  return String(v);
}

function sideRequest(f: SideForm): CompareSide | null {
  if (f.datasetId === null) return null;
  const period = f.from !== '' && f.to !== '' ? { period: { from: dayStart(f.from), to: dayAfter(f.to) } } : {};
  return { datasetId: f.datasetId, stage: f.stage, ...period };
}

function SidePicker(p: { label: string; side: 'left' | 'right'; form: SideForm; onChange(f: SideForm): void }) {
  const t = useT();
  const datasets = useProject()?.datasets ?? [];
  const { form } = p;
  return (
    <fieldset className="tw-compare-side">
      <legend>{p.label}</legend>
      <label className="tw-field">
        <span>{t('Dataset')}</span>
        <select
          data-testid={TID.compareDataset(p.side)}
          value={form.datasetId ?? ''}
          onChange={(e) => p.onChange({ ...form, datasetId: e.target.value })}
        >
          {datasets.map((d) => (
            <option key={d.id} value={d.id}>
              {d.name}
            </option>
          ))}
        </select>
      </label>
      <label className="tw-field">
        <span>{t('Stage')}</span>
        <select
          data-testid={TID.compareStage(p.side)}
          value={form.stage}
          onChange={(e) => p.onChange({ ...form, stage: e.target.value as 'working' | 'output' })}
        >
          <option value="working">{t('Working (all rows)')}</option>
          <option value="output">{t('Output (after filters and selection)')}</option>
        </select>
      </label>
      <div className="tw-compare-period">
        <label className="tw-field">
          <span>{t('Period from')}</span>
          <input
            type="date"
            data-testid={TID.comparePeriod(p.side, 'from')}
            value={form.from}
            onChange={(e) => p.onChange({ ...form, from: e.target.value })}
          />
        </label>
        <label className="tw-field">
          <span>{t('to (inclusive)')}</span>
          <input
            type="date"
            data-testid={TID.comparePeriod(p.side, 'to')}
            value={form.to}
            onChange={(e) => p.onChange({ ...form, to: e.target.value })}
          />
        </label>
      </div>
    </fieldset>
  );
}

export function CompareView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const datasets = project?.datasets ?? [];
  const first = datasetFor(p.tab, project) ?? datasets[0]?.id ?? null;
  const [left, setLeft] = useState<SideForm>({ datasetId: first, stage: 'working', from: '', to: '' });
  // Another dataset when there is one; otherwise the same dataset's output.
  const other = datasets.find((d) => d.id !== first)?.id ?? null;
  const [right, setRight] = useState<SideForm>({
    datasetId: other ?? first,
    stage: other === null ? 'output' : 'working',
    from: '',
    to: '',
  });
  const [key, setKey] = useState<string[]>([]);
  const [totals, setTotals] = useState(false);
  const [names, setNames] = useState<string[]>([]);
  const [result, setResult] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState(false);

  // The columns both sides have, as key candidates.
  useEffect(() => {
    let live = true;
    const schema = (f: SideForm) =>
      f.datasetId === null ? Promise.resolve(null) : engine.getSchema(f.datasetId, f.stage).catch(() => null);
    void Promise.all([schema(left), schema(right)]).then(([a, b]: (TableSchema | null)[]) => {
      if (!live) return;
      const theirs = new Set((b?.columns ?? []).map((c) => c.name));
      setNames((a?.columns ?? []).map((c) => c.name).filter((n) => theirs.has(n)));
    });
    return () => {
      live = false;
    };
  }, [engine, left, right]);

  const run = async () => {
    const l = sideRequest(left);
    const r = sideRequest(right);
    if (l === null || r === null) return;
    setBusy(true);
    const done = await attempt(async () => {
      const h = await engine.compareDatasets({ left: l, right: r, key: key.filter((k) => names.includes(k)), totals });
      useWorkbench.getState().trackJob(h, t('Compare'));
      return engine.awaitJob<Comparison>(h);
    });
    setBusy(false);
    if (done !== null) setResult(done);
  };

  return (
    <div className="tw-view tw-compare-view" data-testid={TID.compareView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Compare')}</strong>
        <span className="tw-view-meta">
          {t('two datasets, two stages or two periods, side by side; nothing is recorded')}
        </span>
      </div>
      <div className="tw-compare-form">
        <SidePicker label={t('Left')} side="left" form={left} onChange={setLeft} />
        <SidePicker label={t('Right')} side="right" form={right} onChange={setRight} />
        <fieldset className="tw-compare-side" data-testid={TID.compareKey}>
          <legend>{t('Match rows by')}</legend>
          {names.length === 0 && <p className="tw-muted">{t('The two sides have no column in common.')}</p>}
          {names.map((n) => (
            <label key={n} className="tw-radio">
              <input
                type="checkbox"
                checked={key.includes(n)}
                onChange={(e) => setKey(e.target.checked ? [...key, n] : key.filter((k) => k !== n))}
              />{' '}
              {n}
            </label>
          ))}
          <p className="tw-hint">
            {t('With no key, rows of one dataset match as the same rows, and rows of two datasets by position.')}
          </p>
          <label className="tw-radio">
            <input
              type="checkbox"
              data-testid={TID.compareTotals}
              checked={totals}
              onChange={(e) => setTotals(e.target.checked)}
            />{' '}
            {t('Compare totals (row counts and sums per key)')}
          </label>
        </fieldset>
      </div>
      <div className="tw-actions">
        <button
          type="button"
          className="tw-primary"
          data-testid={TID.compareRun}
          disabled={busy || left.datasetId === null || right.datasetId === null}
          onClick={() => void run()}
        >
          {busy ? t('Comparing…') : t('Compare')}
        </button>
      </div>
      {result !== null && <ComparisonResult result={result} />}
    </div>
  );
}

function ComparisonResult(p: { result: Comparison }): React.JSX.Element {
  const t = useT();
  const r = p.result;
  const side = (s: Comparison['left']) => {
    const stage = s.stage === 'working' ? t('working data') : t('output');
    const what =
      s.period === null
        ? stage
        : t('{stage}, {from} to before {to}', {
            stage,
            from: s.period.from.slice(0, 10),
            to: s.period.to.slice(0, 10),
          });
    const count = r.totals
      ? t('{count, plural, one {# group} other {# groups}}', { count: s.rows })
      : t('{count, plural, one {# row} other {# rows}}', { count: s.rows });
    return t('{dataset} ({what}): {count}', { dataset: s.name, what, count });
  };
  return (
    <section className="tw-compare-result" aria-label={t('Comparison')}>
      <p className="tw-muted">{t('Left: {left}. Right: {right}.', { left: side(r.left), right: side(r.right) })}</p>
      <ul className="tw-compare-summary" data-testid={TID.compareSummary}>
        {r.summary.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <h3 className="tw-prop-subtitle">{t('Columns')}</h3>
      <div className="tw-table-scroll">
        <table className="tw-table" aria-label={t('Compared columns')}>
          <thead>
            <tr>
              <th scope="col">{t('Column')}</th>
              <th scope="col">{t('Left')}</th>
              <th scope="col">{t('Right')}</th>
              <th scope="col" className="tw-num">
                {t('Differing')}
              </th>
            </tr>
          </thead>
          <tbody>
            {r.columns.map((c) => (
              <tr key={c.name}>
                <td>{c.name}</td>
                <td>{c.left === null ? '—' : `${c.left.type}${c.left.unit === null ? '' : ` · ${c.left.unit}`}`}</td>
                <td>
                  {c.right === null ? '—' : `${c.right.type}${c.right.unit === null ? '' : ` · ${c.right.unit}`}`}
                </td>
                <td className="tw-num">{formatCount(c.differing)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <h3 className="tw-prop-subtitle">
        {r.truncated
          ? t('Differences ({count}, the first {listed} listed)', {
              count: r.changedCells + r.onlyLeft + r.onlyRight,
              listed: r.differences.length,
            })
          : t('Differences ({count})', { count: r.changedCells + r.onlyLeft + r.onlyRight })}
      </h3>
      <div className="tw-table-scroll">
        <table className="tw-table" data-testid={TID.compareDifferences} aria-label={t('Differences')}>
          <thead>
            <tr>
              <th scope="col">{t('Difference')}</th>
              <th scope="col">{t('Row')}</th>
              <th scope="col">{t('Column')}</th>
              <th scope="col">{t('Left')}</th>
              <th scope="col">{t('Right')}</th>
              <th scope="col">{t('Why')}</th>
            </tr>
          </thead>
          <tbody>
            {r.differences.map((d, i) => (
              <tr key={i} data-kind={d.kind}>
                <td>
                  {d.kind === 'changed'
                    ? t('Changed')
                    : d.kind === 'only_left'
                      ? t('Only on the left')
                      : t('Only on the right')}
                </td>
                <td>
                  {d.key.length > 0
                    ? d.key.map(cellText).join(', ')
                    : [
                        d.leftRow === null ? null : t('left {row}', { row: d.leftRow + 1 }),
                        d.rightRow === null ? null : t('right {row}', { row: d.rightRow + 1 }),
                      ]
                        .filter((x) => x !== null)
                        .join(' · ')}
                </td>
                <td>{d.column ?? ''}</td>
                <td>{cellText(d.left)}</td>
                <td>{cellText(d.right)}</td>
                <td>{d.why.join(' ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
