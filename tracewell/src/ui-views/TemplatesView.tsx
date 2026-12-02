/**
 * Mapping templates (FR-IMP-06): the user's saved ways of reading recurring files. A template is
 * saved from a dataset as the user left its columns (names, types, units, roles, null markers,
 * date formats and time zones); the import preview applies it to every later file with the same
 * columns. Templates hold no data and belong to the user, not to the project.
 */
import { useEffect, useState } from 'react';
import type { DatasetId, MappingTemplate } from '@tw/model';
import { useWorkbench, type CentreViewProps, useT } from '@tw/ui-shell';
import { attempt, datasetFor, useProject } from './hooks';
import { TID } from './testids';

export function TemplatesView(p: CentreViewProps): React.JSX.Element {
  const t = useT();
  const { engine } = p;
  const project = useProject();
  const readOnly = useWorkbench((s) => s.project?.readOnly === true);
  const [templates, setTemplates] = useState<MappingTemplate[] | null>(null);
  const [version, setVersion] = useState(0);
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<DatasetId | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    engine.listMappingTemplates().then(
      (list) => live && setTemplates(list),
      () => live && setTemplates([]),
    );
    return () => {
      live = false;
    };
  }, [engine, version]);

  const datasets = project?.datasets ?? [];
  const datasetId = picked ?? datasetFor(p.tab, project) ?? datasets[0]?.id ?? null;

  const save = async () => {
    if (datasetId === null) return;
    setBusy(true);
    const saved = await attempt(() => engine.saveMappingTemplate({ datasetId, name }));
    setBusy(false);
    if (saved !== null) {
      setName('');
      setVersion((v) => v + 1);
    }
  };

  const remove = async (tpl: MappingTemplate) => {
    setBusy(true);
    const done = await attempt(() => engine.deleteMappingTemplate(tpl.id).then(() => true));
    setBusy(false);
    if (done !== null) setVersion((v) => v + 1);
  };

  return (
    <div className="tw-view tw-templates-view" data-testid={TID.templatesView}>
      <div className="tw-view-toolbar">
        <strong className="tw-view-title">{t('Mapping templates')}</strong>
        <span className="tw-view-meta">
          {templates === null
            ? t('applied in the import preview to files with the same columns')
            : t('{count} saved · applied in the import preview to files with the same columns', {
                count: templates.length,
              })}
        </span>
      </div>
      <div className="tw-import-body">
        <section className="tw-section" aria-labelledby="tpl-save">
          <h3 id="tpl-save" className="tw-section-title">
            {t("Save a dataset's columns as a template")}
          </h3>
          {datasets.length === 0 ? (
            <p className="tw-hint">
              {t('Import a file and set its columns as they should be read, then save them here.')}
            </p>
          ) : (
            <form
              className="tw-template-form"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <label className="tw-inline-field">
                {t('Dataset')}
                <select
                  data-testid={TID.templateDataset}
                  value={datasetId ?? ''}
                  onChange={(e) => setPicked(e.target.value)}
                >
                  {datasets.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="tw-inline-field">
                {t('Template name')}
                <input
                  data-testid={TID.templateName}
                  value={name}
                  maxLength={200}
                  placeholder={t('e.g. Daily well report, operator A')}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <button
                type="submit"
                className="tw-primary"
                data-testid={TID.templateSave}
                disabled={busy || readOnly || name.trim() === ''}
              >
                {t('Save template')}
              </button>
            </form>
          )}
          <p className="tw-hint">
            {t('A template of the same name is replaced. It holds header text and column settings, never values.')}
          </p>
        </section>
        <section className="tw-section" aria-labelledby="tpl-list">
          <h3 id="tpl-list" className="tw-section-title">
            {t('Saved templates')}
          </h3>
          {templates !== null && templates.length === 0 && <p className="tw-hint">{t('No templates saved yet.')}</p>}
          {templates !== null && templates.length > 0 && (
            <table className="tw-table">
              <thead>
                <tr>
                  <th scope="col">{t('Name')}</th>
                  <th scope="col">{t('Columns')}</th>
                  <th scope="col">{t('Saved from')}</th>
                  <th scope="col">{t('Saved')}</th>
                  <th scope="col" aria-label={t('Actions')} />
                </tr>
              </thead>
              <tbody>
                {templates.map((tpl) => (
                  <tr key={tpl.id} data-testid={TID.templateRow(tpl.id)}>
                    <td>{tpl.name}</td>
                    <td title={tpl.columns.map((c) => c.sourceHeader.join(' / ')).join(', ')}>{tpl.columns.length}</td>
                    <td>
                      {tpl.savedFrom.fileName} <span className="tw-muted">({tpl.savedFrom.format.toUpperCase()})</span>
                    </td>
                    <td>
                      {t('{time} UTC', { time: tpl.savedAt.slice(0, 16).replace('T', ' ') })}{' '}
                      <span className="tw-muted">{t('by {who}', { who: tpl.savedBy })}</span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="tw-link"
                        data-testid={TID.templateDelete(tpl.id)}
                        disabled={busy}
                        onClick={() => void remove(tpl)}
                      >
                        {t('Delete')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>
    </div>
  );
}
