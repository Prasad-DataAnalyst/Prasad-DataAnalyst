/**
 * The enterprise window frame (SAD section 15): menu bar, process toolbar, the views in tabs with
 * three docks around them for the Project, Properties, Issues, Log and Jobs panels (UI-06, decision
 * D-27), and the status bar. Views and commands are injected, so the frame knows nothing about what
 * they show. Its text is translated, and in a right-to-left language it is mirrored (UI-09, D-29).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Group, Panel, Separator, type GroupImperativeHandle } from 'react-resizable-panels';
import type { EngineClient } from '@tw/engine-api';
import { CommandPalette } from './CommandPalette';
import {
  fieldKeepsKey,
  getCommands,
  matchShortcut,
  registerCommands,
  type Command,
  type CommandContext,
} from './commands';
import { Announcer } from './Announcer';
import { AboutDialog, ErrorBanner, ReasonDialog } from './dialogs';
import { EngineProvider, toErrorData } from './engine-context';
import { MenuBar, focusMenuBar } from './MenuBar';
import { DockView } from './Docks';
import { localeInfo, msg } from './i18n';
import { LanguageDialog } from './LanguageDialog';
import { LayoutsDialog, PanelSizesDialog, PanelsDialog } from './LayoutDialogs';
import { dockSide, docksInUse, panelLayouts, panelSizesOf, type Dock, type PanelId } from './layout';
import { ProcessToolbar } from './ProcessToolbar';
import { PALETTE_ID } from './palette';
import { ProjectTree } from './ProjectTree';
import { StatusBar } from './StatusBar';
import { richText } from './rich';
import { stageStates } from './stages';
import { activeDataset, roleOf, useT, useWorkbench } from './store';
import type { CentreTab, CentreTabKind } from './types';
import './tokens.css';
import './shell.css';

export interface CentreViewProps {
  tab: CentreTab;
  engine: EngineClient;
}

export interface ShellViews {
  centre: Record<CentreTabKind, React.ComponentType<CentreViewProps>>;
  properties: React.ComponentType<{ engine: EngineClient }>;
  issuesPanel: React.ComponentType<{ engine: EngineClient }>;
  logPanel: React.ComponentType<{ engine: EngineClient }>;
  jobsPanel: React.ComponentType<{ engine: EngineClient }>;
  /**
   * Mounted whatever the layout: the dialogs the views' commands open, and anything else that must
   * not depend on a panel being docked and in front (decision D-27).
   */
  host: React.ComponentType<{ engine: EngineClient }>;
}

export interface AppShellProps {
  engine: EngineClient;
  edition: 'lite' | 'desktop';
  owner: string;
  appVersion: string;
  views: ShellViews;
  commands: Command[];
  /** Open-issue count for the toolbar; null until checks have run. */
  openIssues?: number | null;
}

const REGIONS = ['menubar', 'toolbar', 'left', 'centre', 'right', 'bottom', 'status'] as const;
const FOCUSABLE = 'button:not([disabled]), [tabindex="0"], input, select, textarea, [href]';

type LayoutDialog = 'panels' | 'sizes' | 'layouts' | 'language';

/** Each splitter's name, by the side of the window its dock is on. */
const RESIZE: Readonly<Record<Dock, string>> = {
  left: msg('Resize the left dock'),
  right: msg('Resize the right dock'),
  bottom: msg('Resize the bottom dock'),
};

/** What working in a role other than Analyst means, said whole so a translation can order it. */
const MODE_TEXT: Readonly<Record<'Reviewer' | 'Viewer', string>> = {
  Reviewer: msg(
    '<b>Reviewer mode.</b> A Reviewer reads a project, comments on issues, assigns them and signs datasets off; nothing else in the project can be changed. File › Switch profile… changes who is working.',
  ),
  Viewer: msg(
    '<b>Viewer mode.</b> A Viewer reads a project; nothing else in the project can be changed. File › Switch profile… changes who is working.',
  ),
};

function builtInCommands(
  openAbout: () => void,
  openShortcuts: () => void,
  openPalette: () => void,
  openLayoutDialog: (d: LayoutDialog) => void,
): Command[] {
  return [
    {
      id: PALETTE_ID,
      label: msg('Command palette…'),
      menu: 'view',
      shortcut: 'Ctrl+Shift+P',
      enabled: () => true,
      run: openPalette,
    },
    {
      id: 'view.theme',
      label: msg('Light/Dark theme'),
      menu: 'view',
      enabled: () => true,
      run: ({ store }) => store.setTheme(store.theme === 'light' ? 'dark' : 'light'),
    },
    {
      id: 'view.density',
      label: msg('Compact/Comfortable density'),
      menu: 'view',
      enabled: () => true,
      run: ({ store }) => store.setDensity(store.density === 'compact' ? 'comfortable' : 'compact'),
    },
    {
      id: 'view.arrange',
      label: msg('Panels…'),
      menu: 'view',
      enabled: () => true,
      run: () => openLayoutDialog('panels'),
    },
    {
      id: 'view.panel-sizes',
      label: msg('Panel sizes…'),
      menu: 'view',
      enabled: () => true,
      run: () => openLayoutDialog('sizes'),
    },
    {
      id: 'view.layouts',
      label: msg('Layouts…'),
      menu: 'view',
      enabled: () => true,
      run: () => openLayoutDialog('layouts'),
    },
    {
      id: 'view.language',
      label: msg('Language…'),
      menu: 'view',
      enabled: () => true,
      run: () => openLayoutDialog('language'),
    },
    {
      id: 'help.shortcuts',
      label: msg('Keyboard shortcuts'),
      menu: 'help',
      enabled: () => true,
      run: openShortcuts,
    },
    { id: 'help.about', label: msg('About Tracewell'), menu: 'help', enabled: () => true, run: openAbout },
  ];
}

export function AppShell(p: AppShellProps): React.JSX.Element {
  const state = useWorkbench();
  const t = useT();
  const dir = localeInfo(state.locale).dir;
  const [about, setAbout] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [palette, setPalette] = useState(false);
  const [layoutDialog, setLayoutDialog] = useState<LayoutDialog | null>(null);
  const across = useRef<GroupImperativeHandle | null>(null);
  const down = useRef<GroupImperativeHandle | null>(null);
  const [reason, setReason] = useState<{ title: string; suggestion?: string; resolve(r: string | null): void } | null>(
    null,
  );
  const fileInput = useRef<HTMLInputElement>(null);
  const filePick = useRef<((f: File | null) => void) | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const commands = useMemo(() => {
    registerCommands([
      ...builtInCommands(
        () => setAbout(true),
        () => setShortcuts(true),
        () => setPalette(true),
        (d) => setLayoutDialog(d),
      ),
      ...p.commands,
    ]);
    return getCommands();
  }, [p.commands]);

  const ctx = useCallback(
    (): CommandContext => ({
      engine: p.engine,
      store: useWorkbench.getState(),
      requestReason: (title, suggestion) =>
        new Promise((resolve) =>
          setReason(suggestion === undefined ? { title, resolve } : { title, suggestion, resolve }),
        ),
      pickFile: (accept) =>
        new Promise((resolve) => {
          const input = fileInput.current;
          if (input === null) {
            resolve(null);
            return;
          }
          filePick.current = resolve;
          input.accept = accept;
          input.value = '';
          input.click();
        }),
      download: (bytes, fileName, mime) => {
        const url = URL.createObjectURL(new Blob([bytes.slice()], { type: mime }));
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.rel = 'noopener';
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      },
    }),
    [p.engine, setReason],
  );

  const run = useCallback(
    (c: Command) => {
      if (!c.enabled(useWorkbench.getState())) return;
      Promise.resolve()
        .then(() => c.run(ctx()))
        .catch((e: unknown) => useWorkbench.getState().showError(toErrorData(e)));
    },
    [ctx],
  );

  // Engine handshake and event wiring.
  useEffect(() => {
    let live = true;
    const store = useWorkbench.getState();
    p.engine.hello().then(
      (info) => live && store.setEngineInfo(info),
      (e: unknown) => live && store.showError(toErrorData(e)),
    );
    p.engine.getProject().then(
      (project) => live && store.setProject(project),
      () => undefined,
    );
    const off = p.engine.onEvent((e) => {
      const s = useWorkbench.getState();
      if (e.type.startsWith('job.')) s.updateJob(e);
      if (e.type === 'project.changed') {
        p.engine.getProject().then(
          (project) => live && useWorkbench.getState().setProject(project),
          (err: unknown) => live && useWorkbench.getState().showError(toErrorData(err)),
        );
      }
    });
    return () => {
      live = false;
      off();
    };
  }, [p.engine]);

  // Global keyboard: F10 or a lone Alt for the menu bar, F6 region cycling, command shortcuts.
  useEffect(() => {
    let altAlone = false;
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt' && altAlone) {
        e.preventDefault();
        focusMenuBar(rootRef.current ?? document);
      }
      altAlone = false;
    };
    const onKey = (e: KeyboardEvent) => {
      altAlone = e.key === 'Alt' && !e.ctrlKey && !e.shiftKey && !e.metaKey;
      if (e.key === 'F10') {
        e.preventDefault();
        focusMenuBar(rootRef.current ?? document);
        return;
      }
      if (e.key === 'F6') {
        e.preventDefault();
        cycleRegion(rootRef.current, e.shiftKey ? -1 : 1);
        return;
      }
      if (fieldKeepsKey(e, e.target instanceof HTMLElement ? e.target : null)) return;
      const c = matchShortcut(e);
      if (c !== undefined) {
        e.preventDefault();
        run(c);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [run]);

  const states = stageStates(
    state.project,
    p.openIssues === undefined || p.openIssues === null ? null : { open: p.openIssues },
  );
  const rulePackLabel =
    state.project?.rulePacks.map((r) => `${r.id.replace(/^tracewell\./, '')} ${r.version}`).join(', ') || 'generic-dq';
  const activeTab = state.tabs.find((t) => t.id === state.activeTabId) ?? null;
  const Centre = activeTab === null ? null : p.views.centre[activeTab.kind];
  const Properties = p.views.properties;
  const IssuesPanel = p.views.issuesPanel;
  const LogPanel = p.views.logPanel;
  const JobsPanel = p.views.jobsPanel;
  const layout = state.layout;
  const inUse = docksInUse(layout);
  const renderPanel = (panel: PanelId): React.ReactNode => {
    switch (panel) {
      case 'project':
        return <ProjectTree project={state.project} selection={state.selection} onSelect={state.select} />;
      case 'properties':
        return <Properties engine={p.engine} />;
      case 'issues':
        return <IssuesPanel engine={p.engine} />;
      case 'log':
        return <LogPanel engine={p.engine} />;
      case 'jobs':
        return <JobsPanel engine={p.engine} />;
    }
  };
  const dock = (d: Dock) => (
    <Panel
      id={d}
      key={d}
      defaultSize={String(layout.sizes[d])}
      minSize="10"
      className="tw-pane"
      data-region={d}
      dir={dir}
    >
      <DockView
        dock={d}
        layout={layout}
        render={renderPanel}
        onFront={(panel) => state.showPanel(panel)}
        onArrange={() => setLayoutDialog('panels')}
      />
    </Panel>
  );
  // What the splitters show, kept when dragged; a dock not in use keeps its size for when it returns.
  const recordSizes = () => {
    const s = useWorkbench.getState();
    s.setPanelSizes(
      panelSizesOf(across.current?.getLayout() ?? {}, down.current?.getLayout() ?? {}, s.layout.sizes),
      false,
    );
  };

  // A layout set by a command or dialog: the splitters take its sizes. A splitter group sees a dock
  // added or removed only after a frame, and refuses sizes for the panels it no longer has, so the
  // sizes go in on the next frame, and again on the one after while the group catches up.
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const apply = () => {
      const l = useWorkbench.getState().layout;
      const sizes = panelLayouts(l.sizes, docksInUse(l));
      try {
        across.current?.setLayout(sizes.across);
        down.current?.setLayout(sizes.down);
      } catch {
        if (++tries < 10) frame = requestAnimationFrame(apply);
      }
    };
    frame = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(frame);
  }, [state.layoutVersion]);

  // The window's title names the view in front and the project (WCAG 2.2 2.4.2).
  const projectName = state.project?.name;
  useEffect(() => {
    document.title = [activeTab?.title, projectName, 'Tracewell']
      .filter((t) => t !== undefined && t !== '')
      .join(' – ');
  }, [activeTab?.title, projectName]);

  return (
    <EngineProvider engine={p.engine}>
      <div ref={rootRef} className="tw-app" data-theme={state.theme} data-density={state.density}>
        <div data-region="menubar">
          <MenuBar commands={commands} state={state} run={run} />
        </div>
        <div data-region="toolbar">
          <ProcessToolbar states={states} commands={commands} state={state} run={run} rulePackLabel={rulePackLabel} />
        </div>
        <ErrorBanner error={state.lastError} onDismiss={() => state.showError(null)} />
        {roleOf(state) !== 'Analyst' && (
          <div className="tw-mode-banner" role="note" data-testid="tw-mode-banner">
            {richText(t(MODE_TEXT[roleOf(state) as 'Reviewer' | 'Viewer']), {
              b: (inner) => <strong>{inner}</strong>,
            })}
          </div>
        )}
        {state.project?.readOnly === true && (
          <div className="tw-readonly-banner" role="alert" data-testid="tw-read-only">
            {richText(
              t(
                '<b>Read-only project.</b> Its integrity checks failed when it was opened, so nothing can be changed and nothing was repaired. The Issues panel lists what failed. To keep working, import the original files into a new project.',
              ),
              { b: (inner) => <strong>{inner}</strong> },
            )}
          </div>
        )}
        <main className="tw-main">
          {/* The splitters are thin, so they do not take clicks meant for the panes beside them; View › Panel
              sizes… does what dragging them does, with controls of full size (WCAG 2.2 2.5.7 and 2.5.8). */}
          <Group orientation="vertical" className="tw-group" groupRef={down} onLayoutChanged={recordSizes}>
            <Panel id="workbench" defaultSize={String(inUse.bottom ? 100 - layout.sizes.bottom : 100)} minSize="30">
              {/* The splitter group works in screen terms (an arrow key or a drag to the left moves a
                  splitter left), so it is laid out left to right even in a right-to-left language,
                  with its panes in mirrored order; each pane is written in the language's direction. */}
              <Group
                key={dir}
                dir="ltr"
                orientation="horizontal"
                className="tw-group"
                groupRef={across}
                onLayoutChanged={recordSizes}
              >
                {mirrored(dir, [
                  inUse.left && dock('left'),
                  inUse.left && (
                    <Separator
                      key="left-splitter"
                      className="tw-separator"
                      aria-label={t(RESIZE[dockSide('left', dir)])}
                    />
                  ),
                  <Panel
                    id="centre"
                    key="centre"
                    defaultSize={String(
                      100 - (inUse.left ? layout.sizes.left : 0) - (inUse.right ? layout.sizes.right : 0),
                    )}
                    minSize="30"
                    className="tw-pane tw-centre"
                    data-region="centre"
                    dir={dir}
                  >
                    <div role="tablist" aria-label={t('Open views')} className="tw-tabs">
                      {state.tabs.map((tab) => (
                        <button
                          key={tab.id}
                          role="tab"
                          id={`tab-${tab.id}`}
                          aria-selected={tab.id === state.activeTabId}
                          aria-controls={`panel-${tab.id}`}
                          aria-keyshortcuts="Delete"
                          title={t('{tab} (Delete closes the tab)', { tab: tab.title })}
                          tabIndex={tab.id === state.activeTabId ? 0 : -1}
                          className="tw-tab"
                          onClick={() => state.activateTab(tab.id)}
                          onKeyDown={(e) => {
                            if (e.key === 'Delete') {
                              e.preventDefault();
                              state.closeTab(tab.id);
                            }
                          }}
                        >
                          <bdi>{tab.title}</bdi>
                          <span
                            className="tw-tab-close"
                            aria-hidden="true"
                            onClick={(e) => {
                              e.stopPropagation();
                              state.closeTab(tab.id);
                            }}
                          >
                            ×
                          </span>
                        </button>
                      ))}
                    </div>
                    {activeTab !== null && Centre !== null ? (
                      <div
                        role="tabpanel"
                        id={`panel-${activeTab.id}`}
                        aria-labelledby={`tab-${activeTab.id}`}
                        className="tw-tabpanel"
                      >
                        <Centre tab={activeTab} engine={p.engine} />
                      </div>
                    ) : (
                      <div className="tw-empty">
                        {roleOf(state) === 'Analyst'
                          ? t(
                              'Import a CSV, Excel, GeoJSON, JSON or Parquet file to begin (File › Import file…, Ctrl+I).',
                            )
                          : t('Open a project to review it (File › Open project…, Ctrl+O).')}
                      </div>
                    )}
                  </Panel>,
                  inUse.right && (
                    <Separator
                      key="right-splitter"
                      className="tw-separator"
                      aria-label={t(RESIZE[dockSide('right', dir)])}
                    />
                  ),
                  inUse.right && dock('right'),
                ])}
              </Group>
            </Panel>
            {inUse.bottom && (
              <Separator key="bottom-splitter" className="tw-separator tw-separator-h" aria-label={t(RESIZE.bottom)} />
            )}
            {inUse.bottom && dock('bottom')}
          </Group>
        </main>
        <div data-region="status">
          <StatusBar project={state.project} user={state.user} edition={p.edition} datasetId={activeDataset(state)} />
        </div>
        <Announcer jobs={state.jobs} />
        <p.views.host engine={p.engine} />
        <input
          ref={fileInput}
          type="file"
          hidden
          data-testid="tw-file-input"
          onChange={(e) => {
            const f = e.currentTarget.files?.[0] ?? null;
            filePick.current?.(f);
            filePick.current = null;
          }}
        />
        <ReasonDialog
          open={reason !== null}
          title={reason?.title ?? ''}
          {...(reason?.suggestion === undefined ? {} : { suggestion: reason.suggestion })}
          onSubmit={(r) => {
            reason?.resolve(r);
            setReason(null);
          }}
          onCancel={() => {
            reason?.resolve(null);
            setReason(null);
          }}
        />
        <AboutDialog
          open={about}
          owner={p.owner}
          appVersion={p.appVersion}
          edition={p.edition}
          onClose={() => setAbout(false)}
        />
        <ShortcutsDialog open={shortcuts} commands={commands} onClose={() => setShortcuts(false)} />
        <CommandPalette open={palette} commands={commands} state={state} run={run} onClose={() => setPalette(false)} />
        <PanelsDialog
          open={layoutDialog === 'panels'}
          layout={layout}
          onApply={(places) => state.arrangePanels(places)}
          onClose={() => setLayoutDialog(null)}
        />
        <PanelSizesDialog
          open={layoutDialog === 'sizes'}
          current={() => useWorkbench.getState().layout.sizes}
          inUse={inUse}
          onApply={(sizes) => state.setPanelSizes(sizes, true)}
          onClose={() => setLayoutDialog(null)}
        />
        <LanguageDialog
          open={layoutDialog === 'language'}
          locale={state.locale}
          onApply={(id) => state.setLocale(id)}
          onClose={() => setLayoutDialog(null)}
        />
        <LayoutsDialog
          open={layoutDialog === 'layouts'}
          saved={state.savedLayouts}
          onSave={(name) => state.saveLayoutAs(name)}
          onApply={(l) => state.applyLayout(l)}
          onDelete={(name) => state.deleteSavedLayout(name)}
          onClose={() => setLayoutDialog(null)}
        />
      </div>
    </EngineProvider>
  );
}

/** The side group's panes in screen order: mirrored in a right-to-left language. */
function mirrored(dir: 'ltr' | 'rtl', panes: React.ReactNode[]): React.ReactNode[] {
  return dir === 'rtl' ? [...panes].reverse() : panes;
}

function cycleRegion(root: HTMLElement | null, dir: 1 | -1): void {
  if (root === null) return;
  const active = document.activeElement;
  const regions = REGIONS.map((r) => root.querySelector<HTMLElement>(`[data-region="${r}"]`)).filter(
    (el): el is HTMLElement => el !== null,
  );
  const current = regions.findIndex((r) => active !== null && r.contains(active));
  for (let step = 1; step <= regions.length; step++) {
    const region = regions[(current + dir * step + regions.length * 2) % regions.length];
    const target = region?.querySelector<HTMLElement>(FOCUSABLE);
    if (target !== null && target !== undefined) {
      target.focus();
      return;
    }
  }
}

function ShortcutsDialog(p: {
  open: boolean;
  commands: readonly Command[];
  onClose(): void;
}): React.JSX.Element | null {
  const ref = useRef<HTMLDialogElement>(null);
  const t = useT();
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (p.open && !d.open) d.showModal();
    if (!p.open && d.open) d.close();
  }, [p.open]);
  if (!p.open) return null;
  const rows = [
    [t('F10'), t('Focus the menu bar')],
    [t('F6 / Shift+F6'), t('Move to the next / previous region')],
    [t('Enter or F2'), t('Edit the selected cell')],
    [t('Esc'), t('Cancel')],
    ...p.commands.filter((c) => c.shortcut !== undefined).map((c) => [c.shortcut as string, t(c.label)]),
  ];
  return (
    <dialog ref={ref} className="tw-dialog" aria-label={t('Keyboard shortcuts')} onClose={p.onClose}>
      <h2 className="tw-dialog-title">{t('Keyboard shortcuts')}</h2>
      <table className="tw-shortcuts">
        <tbody>
          {rows.map(([k, v]) => (
            <tr key={`${k}-${v}`}>
              <td>
                <kbd>{k}</kbd>
              </td>
              <td>{v}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="tw-dialog-actions">
        <button type="button" className="tw-primary" autoFocus onClick={p.onClose}>
          {t('Close')}
        </button>
      </div>
    </dialog>
  );
}
