/**
 * The workbench's commands (SAD section 15): one list for the menus, the process toolbar and the
 * keyboard shortcuts. Theme, density, keyboard shortcuts and About come from the shell itself.
 */
import type { AuditEntry, DatasetId, DatasetSummary, ProjectOpenReport, SaveResult } from '@tw/model';
import { activeDataset, msg, roleOf, t, type Command, type CommandContext, type WorkbenchState } from '@tw/ui-shell';
import { canRedo, heldRedo, newestSeq, redoAction } from './redo';
import { startAttribute } from './AttributionView';
import { startReconcile } from './ReconciliationView';
import { openComparison } from './compare-job';
import { openReport } from './report-job';
import { openStatements } from './statement-job';
import { addPendingImport, openDialog, views } from './store';

const ACCEPT =
  '.csv,.tsv,.txt,.xlsx,.xls,.geojson,.json,.jsonl,.ndjson,.parquet,.fgb,.kml,.kmz,.zip,.shp,.gpkg,.tif,.tiff';
const TWP_TYPE = 'application/vnd.tracewell.project+zip';
const REVERTIBLE = new Set([
  'cell.edit',
  'issue.accept',
  'rows.exclude',
  'step.apply',
  'detection.override',
  'project.area',
]);

export { activeDataset };

const hasProject = (s: WorkbenchState) => s.project !== null;
const analyst = (s: WorkbenchState) => roleOf(s) === 'Analyst';
/** The project can change, and the profile at work is an Analyst, who changes data (FR-AUD-03). */
const writable = (s: WorkbenchState) => s.project !== null && !s.project.readOnly && analyst(s);
const hasData = (s: WorkbenchState) => writable(s) && (s.project?.datasets.length ?? 0) > 0;
const anyData = (s: WorkbenchState) => (s.project?.datasets.length ?? 0) > 0;
/** An Analyst or a Reviewer: who may save, comment on issues and assign them. */
const reviewing = (s: WorkbenchState) => s.project !== null && !s.project.readOnly && roleOf(s) !== 'Viewer';
const signing = (s: WorkbenchState) =>
  s.project !== null && !s.project.readOnly && roleOf(s) === 'Reviewer' && anyData(s);

function datasetName(s: WorkbenchState, id: DatasetId): string {
  return s.project?.datasets.find((d) => d.id === id)?.name ?? id;
}

function openDataTab(s: WorkbenchState, ds: Pick<DatasetSummary, 'id' | 'name'>): void {
  s.openTab({ id: `data-${ds.id}`, kind: 'data', title: ds.name, datasetId: ds.id });
}

function closeAllTabs(s: WorkbenchState): void {
  for (const tab of [...s.tabs]) s.closeTab(tab.id);
  s.select({ kind: 'none' });
}

async function runJob<T>(
  ctx: CommandContext,
  start: () => Promise<{ jobId: string; kind: string }>,
  label: string,
): Promise<T> {
  const handle = await start();
  ctx.store.trackJob(handle as Parameters<WorkbenchState['trackJob']>[0], label);
  return ctx.engine.awaitJob<T>(handle as Parameters<WorkbenchState['trackJob']>[0]);
}

/** The latest change that can still be undone: revertible, and not reverted already. */
export function lastRevertible(entries: readonly AuditEntry[]): AuditEntry | null {
  const reverted = new Set(entries.filter((e) => e.action === 'entry.revert').map((e) => e.target.seq));
  const newestFirst = [...entries].sort((a, b) => b.seq - a.seq);
  return newestFirst.find((e) => REVERTIBLE.has(e.action) && !reverted.has(e.seq)) ?? null;
}

export function defaultCommands(): Command[] {
  return [
    // File
    {
      id: 'file.new',
      label: msg('New project…'),
      menu: 'file',
      enabled: analyst,
      run: () => openDialog({ kind: 'newProject' }),
    },
    {
      id: 'file.open',
      label: msg('Open project…'),
      menu: 'file',
      shortcut: 'Ctrl+O',
      enabled: () => true,
      run: async (ctx) => {
        const file = await ctx.pickFile('.twp');
        if (file === null) return;
        const report = await runJob<ProjectOpenReport>(
          ctx,
          () => ctx.engine.openProject({ kind: 'blob', blob: file, name: file.name }),
          t('Open {file}', { file: file.name }),
        );
        closeAllTabs(ctx.store);
        const first = report.project.datasets[0];
        if (first !== undefined) openDataTab(ctx.store, first);
        openDialog({ kind: 'openReport', report });
      },
    },
    {
      id: 'file.save',
      label: msg('Save project'),
      menu: 'file',
      shortcut: 'Ctrl+S',
      enabled: reviewing,
      run: async (ctx) => {
        const saved = await runJob<SaveResult>(ctx, () => ctx.engine.saveProject(), t('Save project'));
        if (saved.bytes !== undefined) ctx.download(saved.bytes, saved.fileName, TWP_TYPE);
      },
    },
    {
      id: 'file.import',
      label: msg('Import file…'),
      menu: 'file',
      stage: 'import',
      shortcut: 'Ctrl+I',
      enabled: writable,
      run: async (ctx) => {
        const file = await ctx.pickFile(ACCEPT);
        if (file === null) return;
        const preview = await ctx.engine.sniff({ kind: 'blob', blob: file, name: file.name });
        const id = addPendingImport(file, preview);
        ctx.store.openTab({ id, kind: 'import', title: t('Import {file}', { file: file.name }), previewId: id });
      },
    },
    {
      id: 'file.export',
      label: msg('Export…'),
      menu: 'file',
      stage: 'export',
      shortcut: 'Ctrl+E',
      enabled: (s) => anyData(s) && analyst(s),
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        ctx.store.openTab({
          id: `export-${id}`,
          kind: 'export',
          title: t('Export {dataset}', { dataset: datasetName(ctx.store, id) }),
          datasetId: id,
        });
      },
    },
    {
      id: 'file.area',
      label: msg('Project area…'),
      menu: 'file',
      enabled: writable,
      run: () => openDialog({ kind: 'area' }),
    },
    {
      id: 'file.conventions',
      label: msg('Conventions…'),
      menu: 'file',
      enabled: writable,
      run: () => openDialog({ kind: 'conventions' }),
    },
    {
      id: 'file.profile',
      label: msg('Switch profile…'),
      menu: 'file',
      enabled: () => true,
      run: () => openDialog({ kind: 'profile' }),
    },

    // Review (FR-AUD-04, FR-AUD-05)
    {
      id: 'review.compare',
      label: msg('Compare…'),
      menu: 'review',
      enabled: anyData,
      run: (ctx) => openComparison(activeDataset(ctx.store), t),
    },
    {
      id: 'review.signoff',
      label: msg('Sign off dataset…'),
      menu: 'review',
      enabled: signing,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'signoff', datasetId: id });
      },
    },

    // Methane (R1, FR-MET-01 to FR-MET-04)
    {
      id: 'methane.technologies',
      label: msg('Technology library…'),
      menu: 'methane',
      enabled: hasProject,
      run: () => openDialog({ kind: 'technologies' }),
    },
    {
      id: 'methane.role',
      label: msg('Dataset role…'),
      menu: 'methane',
      enabled: anyData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'methaneRole', datasetId: id });
      },
    },
    {
      id: 'methane.hierarchy',
      label: msg('Sites and sources'),
      menu: 'methane',
      enabled: hasProject,
      run: (ctx) => ctx.store.openTab({ id: 'hierarchy', kind: 'hierarchy', title: t('Sites and sources') }),
    },
    {
      id: 'methane.reconciliation',
      label: msg('Reconciliation settings…'),
      menu: 'methane',
      enabled: hasProject,
      run: () => openDialog({ kind: 'reconciliation' }),
    },
    {
      id: 'methane.attribution',
      label: msg('Attribution settings…'),
      menu: 'methane',
      enabled: hasProject,
      run: () => openDialog({ kind: 'attribution' }),
    },
    {
      id: 'methane.reconcile',
      label: msg('Reconcile'),
      menu: 'methane',
      enabled: hasProject,
      run: async (ctx) => {
        ctx.store.openTab({ id: 'reconciliation', kind: 'reconciliation', title: t('Reconciliation') });
        if (ctx.store.project?.methane.reconciliation != null) await startReconcile(ctx.engine, t);
      },
    },
    {
      id: 'methane.attribute',
      label: msg('Attribute'),
      menu: 'methane',
      enabled: hasProject,
      run: async (ctx) => {
        ctx.store.openTab({ id: 'attribution', kind: 'attribution', title: t('Attribution') });
        if (ctx.store.project?.methane.attribution != null) await startAttribute(ctx.engine, t);
      },
    },

    // Reports (FR-EXP-02, SAD decisions D-52 and D-57)
    {
      id: 'reports.production',
      label: msg('Daily or monthly report…'),
      menu: 'reports',
      enabled: anyData,
      run: async (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) await openReport(ctx.engine, id, t);
      },
    },
    {
      id: 'reports.statements',
      label: msg('Emissions statements of LNG cargoes…'),
      menu: 'reports',
      enabled: anyData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openStatements(id, t);
      },
    },

    // Edit
    {
      id: 'edit.cell',
      label: msg('Edit cell'),
      menu: 'edit',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        openDataTab(ctx.store, { id, name: datasetName(ctx.store, id) });
        views.set((s) => ({ editNonce: s.editNonce + 1 }));
      },
    },
    {
      id: 'edit.undo',
      label: msg('Undo last change…'),
      menu: 'edit',
      shortcut: 'Ctrl+Z',
      enabled: writable,
      run: async (ctx) => {
        const page = await ctx.engine.listAudit({ limit: 1000, order: 'desc' });
        const target = lastRevertible(page.items);
        if (target === null) {
          ctx.store.showError({
            code: 'NOT_FOUND',
            message: t('There is no change to undo.'),
            fix: t('Edits, acceptances, exclusions, steps, overrides and project-area changes can be undone.'),
          });
          return;
        }
        const reason = await ctx.requestReason(
          t('Undo entry #{seq} ({action})', { seq: target.seq, action: target.action }),
        );
        if (reason === null) return;
        const project = ctx.store.project;
        // The undone changes Redo can still make again, checked before this revert joins the log.
        const held = await heldRedo(ctx.engine, views.get().redo, project?.id ?? null);
        await ctx.engine.decide({ kind: 'revert', seq: target.seq, reason });
        if (project === null) return;
        const validAt = await newestSeq(ctx.engine);
        views.set({ redo: { projectId: project.id, undone: [...(held?.undone ?? []), target], validAt } });
      },
    },
    {
      id: 'edit.redo',
      label: msg('Redo last undone change…'),
      menu: 'edit',
      shortcut: 'Ctrl+Y',
      enabled: (s) => writable(s) && canRedo(views.get().redo, s.project),
      run: async (ctx) => {
        const held = await heldRedo(ctx.engine, views.get().redo, ctx.store.project?.id ?? null);
        const target = held?.undone.at(-1);
        if (held === null || target === undefined) {
          views.set({ redo: null });
          ctx.store.showError({
            code: 'NOT_FOUND',
            message: t('There is no undone change to redo.'),
            fix: t('Redo makes a change undone in this session again, until the project is changed another way.'),
          });
          return;
        }
        const reason = await ctx.requestReason(
          t('Redo entry #{seq} ({action})', { seq: target.seq, action: target.action }),
          target.reason,
        );
        if (reason === null) return;
        const action = redoAction(target, reason);
        if (action === null) {
          ctx.store.showError({
            code: 'INVALID_INPUT',
            message: t('Entry #{seq} ({action}) cannot be made again.', { seq: target.seq, action: target.action }),
            fix: t('Make the change again yourself.'),
          });
          return;
        }
        if (action.kind === 'decide') await ctx.engine.decide(action.decision);
        else {
          await runJob(
            ctx,
            () => ctx.engine.applyStep(action.datasetId, action.step, action.reason),
            t('Redo entry #{seq}', { seq: target.seq }),
          );
        }
        views.set({ redo: { ...held, undone: held.undone.slice(0, -1), validAt: await newestSeq(ctx.engine) } });
      },
    },

    // View: each panel in front of its dock, wherever it is docked, and back from hidden.
    {
      id: 'view.project',
      label: msg('Project panel'),
      menu: 'view',
      enabled: () => true,
      run: (ctx) => ctx.store.showPanel('project'),
    },
    {
      id: 'view.properties',
      label: msg('Properties panel'),
      menu: 'view',
      enabled: () => true,
      run: (ctx) => ctx.store.showPanel('properties'),
    },
    {
      id: 'view.issues',
      label: msg('Issues panel'),
      menu: 'view',
      enabled: () => true,
      run: (ctx) => ctx.store.showPanel('issues'),
    },
    {
      id: 'view.log',
      label: msg('Log panel'),
      menu: 'view',
      enabled: () => true,
      run: (ctx) => ctx.store.showPanel('log'),
    },
    {
      id: 'view.jobs',
      label: msg('Jobs panel'),
      menu: 'view',
      enabled: () => true,
      run: (ctx) => ctx.store.showPanel('jobs'),
    },
    {
      id: 'view.map',
      label: msg('Map'),
      menu: 'view',
      enabled: anyData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        ctx.store.openTab({
          id: `map-${id}`,
          kind: 'map',
          title: t('Map {dataset}', { dataset: datasetName(ctx.store, id) }),
          datasetId: id,
        });
      },
    },
    {
      id: 'view.chart',
      label: msg('Chart'),
      menu: 'view',
      enabled: anyData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        ctx.store.openTab({
          id: `chart-${id}`,
          kind: 'chart',
          title: t('Chart {dataset}', { dataset: datasetName(ctx.store, id) }),
          datasetId: id,
        });
      },
    },
    {
      id: 'view.register',
      label: msg('Issues register'),
      menu: 'view',
      stage: 'review',
      enabled: anyData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        ctx.store.openTab({
          id: `issues-${id}`,
          kind: 'issues',
          title: t('Issues {dataset}', { dataset: datasetName(ctx.store, id) }),
          datasetId: id,
        });
      },
    },

    // Data
    {
      id: 'data.check',
      label: msg('Run checks'),
      menu: 'data',
      stage: 'check',
      shortcut: 'Ctrl+K',
      enabled: hasData,
      run: async (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        await runJob(
          ctx,
          () => ctx.engine.runChecks(id),
          t('Check {dataset}', { dataset: datasetName(ctx.store, id) }),
        );
        ctx.store.showPanel('issues');
      },
    },
    {
      id: 'data.rulepack',
      label: msg('Install rule-pack…'),
      menu: 'data',
      enabled: writable,
      run: async (ctx) => {
        const file = await ctx.pickFile('.twrules');
        if (file === null) return;
        const reason = await ctx.requestReason(t('Install the rule-pack {file}', { file: file.name }));
        if (reason === null) return;
        await ctx.engine.installRulePack({ kind: 'blob', blob: file, name: file.name }, reason);
        ctx.store.showPanel('log');
      },
    },
    {
      // Later releases of the built-in packs run only once an Analyst moves the project to them (D-47).
      id: 'data.updaterules',
      label: msg('Update built-in rule-packs…'),
      menu: 'data',
      enabled: (s) => writable(s) && (s.project?.newerBuiltinPacks.length ?? 0) > 0,
      run: async (ctx) => {
        const newer = ctx.store.project?.newerBuiltinPacks ?? [];
        if (newer.length === 0) return;
        const reason = await ctx.requestReason(
          t('Run the checks with {packs} from now on', {
            packs: newer.map((r) => `${r.id} ${r.version}`).join(', '),
          }),
        );
        if (reason === null) return;
        await ctx.engine.decide({ kind: 'update_rule_packs', reason });
        ctx.store.showPanel('log');
      },
    },
    {
      id: 'data.templates',
      label: msg('Mapping templates…'),
      menu: 'data',
      stage: 'import',
      enabled: analyst,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        ctx.store.openTab({
          id: 'templates',
          kind: 'templates',
          title: t('Mapping templates'),
          ...(id === null ? {} : { datasetId: id }),
        });
      },
    },
    {
      id: 'data.recipes',
      label: msg('Recipes…'),
      menu: 'data',
      stage: 'export',
      enabled: (s) => anyData(s) && analyst(s),
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        ctx.store.openTab({
          id: `recipes-${id}`,
          kind: 'recipes',
          title: t('Recipes {dataset}', { dataset: datasetName(ctx.store, id) }),
          datasetId: id,
        });
      },
    },
    {
      id: 'data.convert',
      label: msg('Convert units…'),
      menu: 'data',
      stage: 'process',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id === null) return;
        const s = ctx.store.selection;
        const columnId = (s.kind === 'column' || s.kind === 'cell') && s.datasetId === id ? s.columnId : undefined;
        openDialog({ kind: 'convert', datasetId: id, ...(columnId === undefined ? {} : { columnId }) });
      },
    },
    {
      id: 'data.transform',
      label: msg('Transform coordinates…'),
      menu: 'data',
      stage: 'process',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'transform', datasetId: id });
      },
    },
    {
      id: 'data.localTime',
      label: msg('Local time…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'localTime', datasetId: id });
      },
    },
    {
      id: 'data.calculate',
      label: msg('Calculate column…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'calculate', datasetId: id });
      },
    },
    {
      id: 'data.gasProperties',
      label: msg('Gas properties…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'gasProperties', datasetId: id });
      },
    },
    {
      id: 'data.lngEnergy',
      label: msg('LNG energy…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'lngEnergy', datasetId: id });
      },
    },
    {
      id: 'data.boilOff',
      label: msg('Boil-off…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'boilOff', datasetId: id });
      },
    },
    {
      id: 'data.emissions',
      label: msg('Emissions of LNG cargoes…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'emissions', datasetId: id });
      },
    },
    {
      id: 'data.join',
      label: msg('Join columns…'),
      menu: 'data',
      enabled: (s) => hasData(s) && (s.project?.datasets.length ?? 0) > 1,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'join', datasetId: id });
      },
    },
    {
      id: 'data.filter',
      label: msg('Filter…'),
      menu: 'data',
      stage: 'extract',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'filter', datasetId: id });
      },
    },
    {
      id: 'data.columns',
      label: msg('Columns…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'columns', datasetId: id });
      },
    },
    {
      id: 'data.resample',
      label: msg('Resample…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'resample', datasetId: id });
      },
    },
    {
      id: 'data.contract',
      label: msg('Contract…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'contract', datasetId: id });
      },
    },
    {
      id: 'data.place',
      label: msg('Site and asset…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        if (id !== null) openDialog({ kind: 'place', datasetId: id });
      },
    },
    {
      id: 'data.exclude',
      label: msg('Exclude rows…'),
      menu: 'data',
      enabled: hasData,
      run: async (ctx) => {
        const s = ctx.store.selection;
        if (s.kind === 'cell') {
          const reason = await ctx.requestReason(t('Exclude row {row}', { row: s.rowId + 1 }));
          if (reason !== null)
            await ctx.engine.decide({ kind: 'exclude_rows', datasetId: s.datasetId, rows: [s.rowId], reason });
          return;
        }
        if (s.kind === 'issue') {
          const issues = await ctx.engine.listIssues({ limit: 1000 });
          const issue = issues.items.find((i) => i.id === s.issueId);
          if (issue === undefined) return;
          const reason = await ctx.requestReason(t('Exclude every open row of {rule}', { rule: issue.ruleId }));
          if (reason !== null)
            await ctx.engine.decide({
              kind: 'exclude_rows',
              datasetId: issue.datasetId,
              rows: { issueId: issue.id },
              reason,
            });
          return;
        }
        ctx.store.showError({
          code: 'INVALID_INPUT',
          message: t('Choose what to exclude first.'),
          fix: t('Select a cell in the data grid to exclude its row, or an issue to exclude its open rows.'),
        });
      },
    },
    {
      id: 'data.override',
      label: msg('Override detection…'),
      menu: 'data',
      enabled: hasData,
      run: (ctx) => {
        const id = activeDataset(ctx.store);
        const s = ctx.store.selection;
        const columnId = (s.kind === 'column' || s.kind === 'cell') && s.datasetId === id ? s.columnId : undefined;
        if (id !== null)
          openDialog({ kind: 'override', datasetId: id, ...(columnId === undefined ? {} : { columnId }) });
      },
    },

    // Help
    {
      id: 'help.methods',
      label: msg('Calculation methods…'),
      menu: 'help',
      enabled: hasProject,
      run: () => openDialog({ kind: 'methods' }),
    },
    {
      id: 'help.licences',
      label: msg('Open-source licences'),
      menu: 'help',
      enabled: hasProject,
      run: () => openDialog({ kind: 'licences' }),
    },
  ];
}
