/**
 * The comparison view (FR-AUD-05, SAD decision D-19): two datasets, two stages of one dataset or two
 * periods side by side, every column both have or chosen values within a tolerance, such as the
 * volumes a historian's readings make against those accounting reported (decision D-51). The engine
 * counts every difference, lists the first ones and says why where the project knows; the view only
 * asks and shows. Comparing records nothing, so every role may.
 */
import { useState } from 'react';
import type { ColumnPair, ColumnSchema, Comparison, DatasetSummary, TableSchema } from '@tw/model';
import type { EngineClient } from '@tw/engine-api';
import { useWorkbench, type CentreViewProps, useT } from '@tw/ui-shell';
import { ComparisonResult } from './ComparisonResult';
import {
  choices,
  compareRequest,
  firstStage,
  initialCompare,
  isResampled,
  nextKey,
  nextValue,
  numberChoices,
  pairsOn,
  type CompareForm,
  type SideForm,
  type ValueForm,
} from './compare-form';
import { attempt, datasetFor, useEngineQuery, useProject } from './hooks';
import { TID } from './testids';

type SideName = 'left' | 'right';

function SidePicker(p: { label: string; side: SideName; form: SideForm; onChange(f: SideForm): void }) {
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
          onChange={(e) =>
            p.onChange({
              ...form,
              datasetId: e.target.value,
              stage: firstStage(datasets.find((d) => d.id === e.target.value)),
            })
          }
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
          <option value="output">
            {isResampled(datasets.find((d) => d.id === form.datasetId))
              ? t('Output (the periods of the resample)')
              : t('Output (after filters and selection)')}
          </option>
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

function ColumnPicker(p: {
  label: string;
  testId: string;
  columns: ColumnSchema[];
  value: string;
  onChange(name: string): void;
}): React.JSX.Element {
  return (
    <select
      aria-label={p.label}
      data-testid={p.testId}
      value={p.value}
      onChange={(e) => {
        p.onChange(e.target.value);
      }}
    >
      {p.columns.map((c) => (
        <option key={c.id} value={c.name}>
          {c.unit.value === null ? c.name : `${c.name} [${c.unit.value}]`}
        </option>
      ))}
    </select>
  );
}

/** One of the pairs a row of the form edits, with the change of one of its fields. */
function changed<T>(pairs: readonly T[], i: number, patch: Partial<T>): T[] {
  return pairs.map((x, j) => (j === i ? { ...x, ...patch } : x));
}

function KeyRows(p: {
  left: TableSchema;
  right: TableSchema;
  keys: ColumnPair[];
  onChange(keys: ColumnPair[]): void;
}): React.JSX.Element {
  const t = useT();
  const next = nextKey(p.left, p.right, p.keys);
  return (
    <div className="tw-conditions">
      {p.keys.map((k, i) => (
        <div key={i} className="tw-condition" role="group" aria-label={t('Key {n}', { n: i + 1 })}>
          <ColumnPicker
            label={t('Column on the left')}
            testId={TID.compareKeyColumn(i, 'left')}
            columns={choices(p.left)}
            value={k.left}
            onChange={(left) => p.onChange(changed(p.keys, i, { left }))}
          />
          <span>{t('equals')}</span>
          <ColumnPicker
            label={t('Column on the right')}
            testId={TID.compareKeyColumn(i, 'right')}
            columns={choices(p.right)}
            value={k.right}
            onChange={(right) => p.onChange(changed(p.keys, i, { right }))}
          />
          <button
            type="button"
            aria-label={t('Remove key {n}', { n: i + 1 })}
            onClick={() => p.onChange(p.keys.filter((_, j) => j !== i))}
          >
            ✕
          </button>
        </div>
      ))}
      <button
        type="button"
        data-testid={TID.compareAddKey}
        disabled={next === null}
        onClick={() => {
          if (next !== null) p.onChange([...p.keys, next]);
        }}
      >
        {t('+ Add key')}
      </button>
    </div>
  );
}

function ValueRows(p: {
  left: TableSchema;
  right: TableSchema;
  values: ValueForm[];
  onChange(values: ValueForm[]): void;
}): React.JSX.Element {
  const t = useT();
  const next = nextValue(p.left, p.right, p.values);
  if (next === null) return <p className="tw-fail">{t('One of the two sides has no number column.')}</p>;
  const rightColumns = numberChoices(p.right);
  return (
    <>
      <div className="tw-conditions">
        {p.values.map((v, i) => {
          const unit = rightColumns.find((c) => c.name === v.right)?.unit.value ?? null;
          return (
            <div key={i} className="tw-condition" role="group" aria-label={t('Value {n}', { n: i + 1 })}>
              <ColumnPicker
                label={t('Column on the left')}
                testId={TID.compareValueColumn(i, 'left')}
                columns={numberChoices(p.left)}
                value={v.left}
                onChange={(left) => p.onChange(changed(p.values, i, { left }))}
              />
              <span>{t('against')}</span>
              <ColumnPicker
                label={t('Column on the right')}
                testId={TID.compareValueColumn(i, 'right')}
                columns={rightColumns}
                value={v.right}
                onChange={(right) => p.onChange(changed(p.values, i, { right }))}
              />
              <span>{t('within')}</span>
              <input
                className="tw-compare-limit"
                inputMode="decimal"
                aria-label={t("Tolerance in percent of the right's value")}
                data-testid={TID.compareTolerance(i, 'percent')}
                value={v.percent}
                onChange={(e) => p.onChange(changed(p.values, i, { percent: e.target.value }))}
              />
              <span>{t('% or')}</span>
              <input
                className="tw-compare-limit"
                inputMode="decimal"
                aria-label={unit === null ? t('Tolerance as an amount') : t('Tolerance in {unit}', { unit })}
                data-testid={TID.compareTolerance(i, 'amount')}
                value={v.amount}
                onChange={(e) => p.onChange(changed(p.values, i, { amount: e.target.value }))}
              />
              {unit !== null && <span>{unit}</span>}
              <button
                type="button"
                aria-label={t('Remove value {n}', { n: i + 1 })}
                disabled={p.values.length === 1}
                onClick={() => p.onChange(p.values.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </div>
          );
        })}
        <button type="button" data-testid={TID.compareAddValue} onClick={() => p.onChange([...p.values, next])}>
          {t('+ Add value')}
        </button>
      </div>
      <p className="tw-hint">
        {t(
          "Each value on the left is converted to the right's unit. Two values agree when they differ by no more than the percentage of the right's value or the amount, whichever is larger; give one of them or both.",
        )}
      </p>
    </>
  );
}

function useSideSchema(engine: EngineClient, side: SideForm): TableSchema | null {
  const { datasetId, stage } = side;
  return useEngineQuery(
    engine,
    datasetId === null ? null : `${stage}:${datasetId}`,
    () => engine.getSchema(datasetId ?? '', stage),
    ['schema', 'steps', 'datasets'],
  ).data;
}

export function CompareView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const datasets = project?.datasets ?? [];
  const summary = (id: string | null): DatasetSummary | undefined => datasets.find((d) => d.id === id);
  const first = datasetFor(p.tab, project) ?? datasets[0]?.id ?? null;
  const [left, setLeft] = useState<SideForm>({
    datasetId: first,
    stage: firstStage(summary(first)),
    from: '',
    to: '',
  });
  // Another dataset when there is one; otherwise the same dataset's working data against its output.
  const other = datasets.find((d) => d.id !== first)?.id ?? null;
  const [right, setRight] = useState<SideForm>({
    datasetId: other ?? first,
    stage: other !== null ? firstStage(summary(other)) : left.stage === 'output' ? 'working' : 'output',
    from: '',
    to: '',
  });
  const [what, setWhat] = useState<CompareForm['what']>('columns');
  // Null until the analyst changes a pair: the pairs shown are then the ones suggested for the sides.
  const [ownKeys, setKeys] = useState<ColumnPair[] | null>(null);
  const [ownValues, setValues] = useState<ValueForm[] | null>(null);
  const [totals, setTotals] = useState(false);
  const [result, setResult] = useState<Comparison | null>(null);
  const [busy, setBusy] = useState(false);

  const [leftSchema, rightSchema] = [useSideSchema(engine, left), useSideSchema(engine, right)];
  const schemas = leftSchema === null || rightSchema === null ? null : { left: leftSchema, right: rightSchema };
  const isRows = (s: SideForm) => s.stage === 'working' || !isResampled(summary(s.datasetId));
  const sameRows = left.datasetId === right.datasetId && isRows(left) && isRows(right);
  const start = schemas === null ? null : initialCompare(what, schemas.left, schemas.right, sameRows);
  const kept = <T extends ColumnPair>(own: T[] | null, suggested: T[] | undefined): T[] =>
    schemas === null ? [] : pairsOn(schemas.left, schemas.right, own ?? suggested ?? []);
  const keys = kept(ownKeys, start?.keys);
  const values = kept(ownValues, start?.values);

  const setSide = (side: SideName, f: SideForm) => {
    const before = side === 'left' ? left : right;
    // Another table has other columns: what suits them is suggested anew.
    if (f.datasetId !== before.datasetId || f.stage !== before.stage) {
      setKeys(null);
      setValues(null);
    }
    (side === 'left' ? setLeft : setRight)(f);
  };
  const run = async () => {
    const request = compareRequest(left, right, { what, keys, values, totals });
    if (request === null) return;
    setBusy(true);
    const done = await attempt(async () => {
      const h = await engine.compareDatasets(request);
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
        <div className="tw-compare-sides">
          <SidePicker label={t('Left')} side="left" form={left} onChange={(f) => setSide('left', f)} />
          <SidePicker label={t('Right')} side="right" form={right} onChange={(f) => setSide('right', f)} />
        </div>
        <fieldset className="tw-compare-side">
          <legend>{t('What to compare')}</legend>
          <div className="tw-choice-row">
            <label className="tw-radio">
              <input
                type="radio"
                name="tw-compare-what"
                data-testid={TID.compareWhat('columns')}
                checked={what === 'columns'}
                onChange={() => setWhat('columns')}
              />{' '}
              {t('Every column both sides have, cell by cell')}
            </label>
            <label className="tw-radio">
              <input
                type="radio"
                name="tw-compare-what"
                data-testid={TID.compareWhat('values')}
                checked={what === 'values'}
                onChange={() => setWhat('values')}
              />{' '}
              {t('Chosen values, within a tolerance')}
            </label>
          </div>
          {what === 'values' && schemas !== null && (
            <ValueRows left={schemas.left} right={schemas.right} values={values} onChange={setValues} />
          )}
          <label className="tw-radio">
            <input
              type="checkbox"
              data-testid={TID.compareTotals}
              checked={totals}
              onChange={(e) => setTotals(e.target.checked)}
            />{' '}
            {what === 'values'
              ? t('Compare totals (the sums of the values per key)')
              : t('Compare totals (row counts and sums per key)')}
          </label>
        </fieldset>
        <fieldset className="tw-compare-side" data-testid={TID.compareKey}>
          <legend>{t('Match rows where')}</legend>
          {schemas !== null && <KeyRows left={schemas.left} right={schemas.right} keys={keys} onChange={setKeys} />}
          <p className="tw-hint">
            {t('With no key, rows of one dataset match as the same rows, and rows of two datasets by position.')}
          </p>
        </fieldset>
      </div>
      <div className="tw-actions">
        <button
          type="button"
          className="tw-primary"
          data-testid={TID.compareRun}
          disabled={busy || schemas === null}
          onClick={() => void run()}
        >
          {busy ? t('Comparing…') : t('Compare')}
        </button>
      </div>
      {result !== null && <ComparisonResult result={result} />}
    </div>
  );
}
