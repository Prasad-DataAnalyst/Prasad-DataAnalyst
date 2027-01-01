/**
 * Recipes (FR-RCP-01..03): save a dataset's checks, steps and export as a `.twr` file, and run one
 * on another dataset, such as next month's file. Running shows the plan first: which column each
 * recipe column maps to, the steps as they will be applied, and anything that stops it. After a
 * run the issues register shows only issues that are new or changed since the recipe was saved.
 */
import { useState } from 'react';
import type { EngineClient } from '@tw/engine-api';
import type { DatasetId, ExportProfileId, FileInput, RecipePlan, RecipeRun } from '@tw/model';
import {
  engineText,
  formatList,
  msg,
  richText,
  toErrorData,
  useT,
  useWorkbench,
  type CentreViewProps,
} from '@tw/ui-shell';
import { downloadBytes, useReasonPrompt } from './common';
import { attempt, datasetFor, useProject } from './hooks';
import { TID } from './testids';

/** Every export a recipe can end with, by the short name the lists and sentences here give it. */
const PROFILES: Readonly<Record<ExportProfileId, string>> = {
  excel: 'Excel',
  'production-report': msg('Daily or monthly report (Excel)'),
  'emissions-statement': msg('Emissions statement of each LNG cargo (PDF)'),
  csv: 'CSV',
  bi: 'Power BI / Tableau',
  parquet: 'Parquet',
  geojson: 'GeoJSON',
  shapefile: 'Shapefile',
  kml: 'KML',
  flatgeobuf: 'FlatGeobuf',
  geopackage: 'GeoPackage',
  pdf: msg('PDF report'),
};

export function RecipesView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const project = useProject();
  const datasetId = datasetFor(p.tab, project);
  if (datasetId === null)
    return <div className="tw-empty">{t('Import a file before saving or running a recipe.')}</div>;
  return <Recipes engine={p.engine} datasetId={datasetId} />;
}

function Recipes(p: { engine: EngineClient; datasetId: DatasetId }): React.JSX.Element {
  const t = useT();
  const { engine, datasetId } = p;
  const project = useProject();
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);
  const summary = project?.datasets.find((d) => d.id === datasetId);
  const reason = useReasonPrompt();
  const [file, setFile] = useState<File | null>(null);
  const [plan, setPlan] = useState<RecipePlan | null>(null);
  const [run, setRun] = useState<RecipeRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [profile, setProfile] = useState<ExportProfileId | ''>('');
  const [neutralize, setNeutralize] = useState(false);

  const input = (f: File): FileInput => ({ kind: 'blob', blob: f, name: f.name });

  const choose = async (f: File | null) => {
    setFile(f);
    setPlan(null);
    setRun(null);
    if (f === null) return;
    setBusy(true);
    setPlan(await attempt(() => engine.planRecipe(datasetId, input(f))));
    setBusy(false);
  };

  const runRecipe = async () => {
    if (file === null || plan === null) return;
    const why = await reason.ask(
      t('Run the recipe "{name}" v{version}', { name: plan.recipe.name, version: plan.recipe.version }),
      t('Next period, same processing'),
    );
    if (why === null) return;
    setBusy(true);
    const store = useWorkbench.getState();
    try {
      store.showError(null);
      const handle = await engine.applyRecipe(datasetId, input(file), why);
      store.trackJob(handle, t('Recipe {name}', { name: plan.recipe.name }));
      setRun(await engine.awaitJob<RecipeRun>(handle));
      setPlan(null);
    } catch (e) {
      store.showError(toErrorData(e));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    const saved = await attempt(() =>
      engine.saveRecipe({
        datasetId,
        name,
        export: profile === '' ? null : { profile, neutralizeFormulas: profile === 'csv' && neutralize },
      }),
    );
    setBusy(false);
    if (saved !== null) downloadBytes(saved.bytes, saved.fileName, 'application/json');
  };

  const openIssues = () =>
    useWorkbench.getState().openTab({
      id: `issues-${datasetId}`,
      kind: 'issues',
      title: t('Issues {dataset}', { dataset: summary?.name ?? datasetId }),
      datasetId,
    });

  return (
    <div className="tw-view tw-recipes-view" data-testid={TID.recipesView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Recipes · {dataset}', { dataset: summary?.name ?? datasetId })}</strong>
        <span className="tw-view-meta">{t('steps from Check to Export, saved as a .twr file without data')}</span>
      </div>
      <div className="tw-import-body">
        <section className="tw-section" aria-labelledby="rcp-run">
          <h3 id="rcp-run" className="tw-section-title">
            {t('Run a recipe on this dataset')}
          </h3>
          <label className="tw-inline-field">
            {t('Recipe file')}
            <input
              type="file"
              accept=".twr,application/json"
              data-testid={TID.recipeFile}
              disabled={busy || readOnly}
              onChange={(e) => void choose(e.currentTarget.files?.[0] ?? null)}
            />
          </label>
          {plan !== null && <Plan plan={plan} />}
          {plan !== null && (
            <button
              type="button"
              className="tw-primary"
              data-testid={TID.recipeRun}
              disabled={busy || readOnly || !plan.fits}
              onClick={() => void runRecipe()}
            >
              {t('Run recipe')}
            </button>
          )}
          {run !== null && <RunResult run={run} onIssues={openIssues} />}
        </section>
        <section className="tw-section" aria-labelledby="rcp-save">
          <h3 id="rcp-save" className="tw-section-title">
            {t('Save this dataset as a recipe')}
          </h3>
          <p className="tw-hint">
            {t(
              '{count, plural, one {# step} other {# steps}}, {checks}, and the issues found, as rule IDs, column names and counts. No values are saved. Saving again under the name of the recipe last run here gives its next version.',
              {
                count: summary?.steps.length ?? 0,
                checks:
                  project?.rulePacks.length === 0 ? t('not checked yet') : t('the rule packs it was checked with'),
              },
            )}
          </p>
          <form
            className="tw-template-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label className="tw-inline-field">
              {t('Recipe name')}
              <input
                data-testid={TID.recipeName}
                value={name}
                maxLength={200}
                placeholder={t('e.g. Monthly well report')}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="tw-inline-field">
              {t('Export')}
              <select
                data-testid={TID.recipeExport}
                value={profile}
                onChange={(e) => setProfile(e.target.value as ExportProfileId | '')}
              >
                <option value="">{t('None')}</option>
                {Object.entries(PROFILES).map(([id, label]) => (
                  <option key={id} value={id}>
                    {t(label)}
                  </option>
                ))}
              </select>
            </label>
            {profile === 'csv' && (
              <label className="tw-card-option">
                <input type="checkbox" checked={neutralize} onChange={(e) => setNeutralize(e.target.checked)} />
                {t('Neutralise formulas')}
              </label>
            )}
            <button
              type="submit"
              className="tw-primary"
              data-testid={TID.recipeSave}
              disabled={busy || name.trim() === ''}
            >
              {t('Save recipe…')}
            </button>
          </form>
        </section>
      </div>
      {reason.element}
    </div>
  );
}

function Plan(p: { plan: RecipePlan }): React.JSX.Element {
  const t = useT();
  const { plan } = p;
  const r = plan.recipe;
  return (
    <div className="tw-recipe-plan" data-testid={TID.recipePlan}>
      <p>
        {richText(
          t('<b>{name}</b> version {version}, saved {date} by {who}.', {
            name: r.name,
            version: r.version,
            date: r.savedAt.slice(0, 10),
            who: r.savedBy,
          }),
          { b: (inner) => <strong>{inner}</strong> },
        )}{' '}
        {r.check === null
          ? t('Runs no checks.')
          : t('Checks with {packs}.', { packs: formatList(r.check.packs.map((x) => `${x.id} ${x.version}`)) })}{' '}
        {r.export === null ? '' : t('Exports with the {profile} profile.', { profile: t(PROFILES[r.export.profile]) })}
      </p>
      {plan.columns.length > 0 && (
        <table className="tw-table">
          <thead>
            <tr>
              <th scope="col">{t('Recipe column')}</th>
              <th scope="col">{t('In this dataset')}</th>
            </tr>
          </thead>
          <tbody>
            {plan.columns.map((c) => (
              <tr key={c.key}>
                <td>{c.name}</td>
                <td className={c.problem === null ? '' : 'tw-recipe-problem'}>
                  {c.problem === null ? `${c.columnId ?? ''} ✓` : engineText(c.problem, c.problemText, t)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {plan.steps.length > 0 && (
        <ol className="tw-list tw-recipe-steps">
          {plan.steps.map((s, i) => (
            <li key={i}>{engineText(s, plan.stepsText?.[i], t)}</li>
          ))}
        </ol>
      )}
      {plan.problems.length > 0 && (
        <div className="tw-error-note" role="alert">
          {t('The recipe cannot run on this dataset:')}
          <ul>
            {plan.problems.map((x, i) => (
              <li key={i}>{engineText(x, plan.problemsText?.[i], t)}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function RunResult(p: { run: RecipeRun; onIssues(): void }): React.JSX.Element {
  const t = useT();
  const { run } = p;
  const d = run.delta;
  return (
    <div className="tw-template-note" role="status" data-testid={TID.recipeResult}>
      <span>
        {richText(
          run.checked
            ? t('Ran <b>{name}</b> v{version}: {count, plural, one {# step} other {# steps}}, checks run.', {
                name: run.name,
                version: run.version,
                count: run.steps.length,
              })
            : t('Ran <b>{name}</b> v{version}: {count, plural, one {# step} other {# steps}}.', {
                name: run.name,
                version: run.version,
                count: run.steps.length,
              }),
          { b: (inner) => <strong>{inner}</strong> },
        )}{' '}
        {d === null
          ? ''
          : t(
              '{new} new, {changed} changed and {unchanged} unchanged issues since the recipe was saved; {resolved} no longer found.',
              { new: d.new, changed: d.changed, unchanged: d.unchanged, resolved: d.resolved.length },
            )}
        {run.export === null
          ? ''
          : ` ${t('Export with the {profile} profile next.', { profile: t(PROFILES[run.export.profile]) })}`}
      </span>
      {run.checked && (
        <button type="button" className="tw-link" data-testid={TID.recipeIssues} onClick={p.onIssues}>
          {t('Review new and changed issues')}
        </button>
      )}
    </div>
  );
}
