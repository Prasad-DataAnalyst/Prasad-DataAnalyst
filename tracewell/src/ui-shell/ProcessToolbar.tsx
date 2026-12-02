/** The six process stages with their state; each button runs the stage's main command. */
import type { Command } from './commands';
import { msg } from './i18n';
import { useT, type WorkbenchState } from './store';
import { STAGES, STAGE_LABELS, type Stage, type StageState } from './types';

const STATE_TEXT: Record<StageState, string> = {
  idle: msg('not started'),
  active: msg('next'),
  done: msg('done'),
  attention: msg('needs attention'),
};

export function ProcessToolbar(p: {
  states: Record<Stage, StageState>;
  commands: readonly Command[];
  state: WorkbenchState;
  run(c: Command): void;
  rulePackLabel: string;
}): React.JSX.Element {
  const t = useT();
  return (
    <div role="toolbar" aria-label={t('Process stages')} className="tw-toolbar">
      {STAGES.map((stage) => {
        const command = p.commands.find((c) => c.stage === stage);
        const enabled = command !== undefined && command.enabled(p.state);
        const s = p.states[stage];
        return (
          <button
            key={stage}
            type="button"
            className={`tw-stage tw-stage-${s}`}
            data-stage={stage}
            data-state={s}
            disabled={!enabled}
            title={t(command?.label ?? STAGE_LABELS[stage])}
            aria-label={t('{stage}: {state}', { stage: t(STAGE_LABELS[stage]), state: t(STATE_TEXT[s]) })}
            onClick={() => command !== undefined && p.run(command)}
          >
            <span className="tw-stage-dot" aria-hidden="true" />
            {t(STAGE_LABELS[stage])}
          </button>
        );
      })}
      <span className="tw-toolbar-spacer" />
      <span className="tw-toolbar-note">{t('Rules: {packs}', { packs: p.rulePackLabel })}</span>
    </div>
  );
}
