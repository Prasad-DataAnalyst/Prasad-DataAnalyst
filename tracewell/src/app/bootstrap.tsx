/**
 * Starts Tracewell: the engine behind the engine protocol, a protocol check, the analyst's profile
 * on first start, the offer to recover work an earlier session left unsaved (FR-PRJ-03), a new
 * project, then the workbench shell with its views and commands. The engine is the TypeScript one
 * in a module worker, or the native one when the page's container provides it (the host bridge,
 * SAD decision D-14). Nothing here talks to the network; the build's CSP forbids it as well.
 */
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { EngineClient, hostTransport, workerTransport, type EngineHost, type EngineInfo } from '@tw/engine-api';
import type { EngineErrorData, ProjectOpenReport, RecoveryInfo, UserProfile } from '@tw/model';
import {
  AppShell,
  lastProfile,
  loadProfiles,
  rememberProfile,
  toErrorData,
  useWorkbench,
  useT,
  richText,
  t,
  errorText,
} from '@tw/ui-shell';
import { ProfileSetupDialog, SHELL_VIEWS, defaultCommands, openDialog } from '@tw/ui-views';
import { checkProtocol } from './protocol';

declare global {
  interface Window {
    __tracewellReady?: boolean;
    /** Set by a container that runs the native engine for this page (the test harness, later the desktop shell). */
    __tracewellHost?: EngineHost;
  }
}

const OWNER = import.meta.env.VITE_OWNER;
const VERSION = import.meta.env.VITE_APP_VERSION;
const COMMANDS = defaultCommands();

/**
 * The engine worker. `?budget=<bytes>` lowers the memory budget, so the partial-import path can be
 * tried without a huge file; the worker reads it from its name.
 */
function startWorker(): EngineClient {
  const budget = new URLSearchParams(window.location.search).get('budget');
  const name = budget !== null && /^\d+$/.test(budget) ? `budget=${budget}` : 'tracewell-engine';
  const worker = new Worker(new URL('../engine/worker.ts', import.meta.url), { type: 'module', name });
  return new EngineClient(workerTransport(worker));
}

/** The native engine the page's container runs: one session per page load. */
async function startHosted(host: EngineHost): Promise<EngineClient> {
  await host.open();
  return new EngineClient(hostTransport(host));
}

/** The edition the shell names: the native engine is the desktop edition's. */
type Edition = 'lite' | 'desktop';

/** The open-issue count the toolbar shows; null until checks have run. */
function useOpenIssues(engine: EngineClient): number | null {
  const project = useWorkbench((s) => s.project);
  const [count, setCount] = useState<{ key: string; value: number } | null>(null);
  const key = project === null ? '' : `${project.id}:${project.auditHead.seq}`;
  const checked = project !== null && project.rulePacks.length > 0;
  useEffect(() => {
    if (!checked) return;
    let live = true;
    engine.listIssues({ status: ['open', 'partly_resolved'], limit: 1000 }).then(
      (page) => live && setCount({ key, value: page.total }),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [engine, key, checked]);
  if (!checked) return null;
  return count?.key === key ? count.value : (count?.value ?? null);
}

function Workbench(p: { engine: EngineClient; edition: Edition }): React.JSX.Element {
  const openIssues = useOpenIssues(p.engine);
  const theme = useWorkbench((s) => s.theme);
  const density = useWorkbench((s) => s.density);
  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
    document.documentElement.dataset['density'] = density;
  }, [theme, density]);
  useEffect(() => {
    window.__tracewellReady = true;
  }, []);
  return (
    <AppShell
      engine={p.engine}
      edition={p.edition}
      owner={OWNER}
      appVersion={VERSION}
      views={SHELL_VIEWS}
      commands={COMMANDS}
      openIssues={openIssues}
    />
  );
}

function App(p: { engine: EngineClient; info: EngineInfo; edition: Edition }): React.JSX.Element {
  const [profile, setProfile] = useState<UserProfile | null>(() => lastProfile());
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<EngineErrorData | null>(null);
  // Unsaved work of an earlier session: undefined while asking the engine, null when there is none.
  const [recovery, setRecovery] = useState<RecoveryInfo | null | undefined>(undefined);
  const [recovering, setRecovering] = useState(false);
  const theme = useWorkbench((s) => s.theme);
  const density = useWorkbench((s) => s.density);

  useEffect(() => {
    let live = true;
    p.engine.recoveryInfo().then(
      (info) => live && setRecovery(info),
      () => live && setRecovery(null),
    );
    return () => {
      live = false;
    };
  }, [p.engine]);

  useEffect(() => {
    if (profile === null || recovery !== null || ready) return;
    let live = true;
    const start = async () => {
      // Who is working, for every entry from now on (FR-AUD-03). Only an Analyst starts on a new
      // project; a Reviewer or a Viewer opens one.
      await p.engine.setProfile(profile);
      useWorkbench.getState().setUser(profile);
      if (profile.role === 'Analyst') {
        const summary = await p.engine.newProject({ name: t('Untitled project'), profile });
        if (live) useWorkbench.getState().setProject(summary);
      }
      if (live) setReady(true);
    };
    start().catch((e: unknown) => {
      if (live) setError(toErrorData(e));
    });
    return () => {
      live = false;
    };
  }, [p.engine, profile, recovery, ready]);

  const recover = async () => {
    setRecovering(true);
    try {
      if (profile !== null) {
        await p.engine.setProfile(profile);
        useWorkbench.getState().setUser(profile);
      }
      const report = await p.engine.awaitJob<ProjectOpenReport>(await p.engine.recoverProject());
      const store = useWorkbench.getState();
      store.setProject(report.project);
      // As after opening a project: the first dataset is shown.
      const first = report.project.datasets[0];
      if (first !== undefined)
        store.openTab({ id: `data-${first.id}`, kind: 'data', title: first.name, datasetId: first.id });
      if (report.readOnly) openDialog({ kind: 'openReport', report });
      setReady(true);
    } catch (e) {
      setError(toErrorData(e));
    }
  };

  const discard = async () => {
    setRecovering(true);
    await p.engine.discardRecovery().catch(() => undefined);
    setRecovering(false);
    setRecovery(null);
  };

  if (error !== null) return <StartError error={error} />;
  if (profile === null) {
    return (
      <div className="tw-app tw-start" data-theme={theme} data-density={density}>
        <ProfileSetupDialog
          profiles={loadProfiles()}
          onDone={(prof) => {
            rememberProfile(prof);
            setProfile(prof);
          }}
        />
      </div>
    );
  }
  if (recovery !== undefined && recovery !== null && !ready) {
    return (
      <div className="tw-app tw-start" data-theme={theme} data-density={density}>
        <RecoveryPrompt
          info={recovery}
          busy={recovering}
          onRecover={() => void recover()}
          onDiscard={() => void discard()}
        />
      </div>
    );
  }
  if (!ready) {
    return (
      <div className="tw-app tw-start" data-theme={theme} data-density={density} role="status">
        <p className="tw-empty">
          {t('Starting the Tracewell engine ({engine} {version})…', { engine: p.info.name, version: p.info.version })}
        </p>
      </div>
    );
  }
  return <Workbench engine={p.engine} edition={p.edition} />;
}

function RecoveryPrompt(p: {
  info: RecoveryInfo;
  busy: boolean;
  onRecover(): void;
  onDiscard(): void;
}): React.JSX.Element {
  const t = useT();
  const { info } = p;
  const when = t('{time} UTC', { time: info.updatedAt.slice(0, 16).replace('T', ' ') });
  return (
    <section className="tw-recovery" role="alertdialog" aria-labelledby="tw-recovery-title" data-testid="tw-recovery">
      <h2 id="tw-recovery-title">{t('Unsaved work was found')}</h2>
      <p>
        {richText(
          t(
            'Tracewell closed before <b>{name}</b> was saved. The last session recorded {count, plural, one {# change} other {# changes}} that are in no saved project file, the last at {time}.',
            { name: info.name, count: info.unsaved, time: when },
          ),
          { b: (inner) => <strong>{inner}</strong> },
        )}
      </p>
      <p className="tw-muted">
        {t(
          'Recovering rebuilds the project from its original files and its audit log, exactly as it was. Discarding deletes that work for good.',
        )}
      </p>
      <div className="tw-recovery-actions">
        <button
          type="button"
          className="tw-primary"
          disabled={p.busy}
          onClick={p.onRecover}
          data-testid="tw-recovery-recover"
        >
          {p.busy ? t('Recovering…') : t('Recover the project')}
        </button>
        <button type="button" disabled={p.busy} onClick={p.onDiscard} data-testid="tw-recovery-discard">
          {t('Discard and start a new project')}
        </button>
      </div>
    </section>
  );
}

function StartError(p: { error: EngineErrorData }): React.JSX.Element {
  return (
    <div className="tw-app tw-start" role="alert">
      <div className="tw-error-banner">
        <div>
          <strong>{t('Tracewell could not start: {message}', { message: errorText(p.error).message })}</strong>
          <div>{errorText(p.error).fix}</div>
        </div>
      </div>
    </div>
  );
}

/** Mounts Tracewell into `root`. Tests may pass their own engine client. */
export async function bootstrap(root: HTMLElement, o: { engine?: EngineClient } = {}): Promise<void> {
  const reactRoot = createRoot(root);
  const host = window.__tracewellHost;
  try {
    const engine = o.engine ?? (host === undefined ? startWorker() : await startHosted(host));
    const info = await engine.hello();
    checkProtocol(info.protocol);
    const edition: Edition = o.engine === undefined && host !== undefined ? 'desktop' : 'lite';
    reactRoot.render(
      <StrictMode>
        <App engine={engine} info={info} edition={edition} />
      </StrictMode>,
    );
  } catch (e) {
    reactRoot.render(<StartError error={toErrorData(e)} />);
  }
}
