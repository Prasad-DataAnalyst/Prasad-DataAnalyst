/**
 * The command palette (UI-06): Ctrl+Shift+P, then a few letters of any command, then Enter. It
 * lists the same commands as the menus, runs them through the same runner, and marks those that
 * cannot run now rather than hiding them. A WAI-ARIA combobox: Up and Down move through the list,
 * Enter runs, Escape closes.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Command } from './commands';
import { searchCommands } from './palette';
import { useT, type WorkbenchState } from './store';

/** The commands run from the palette this session, the latest first. */
const recent: string[] = [];

interface PaletteProps {
  open: boolean;
  commands: readonly Command[];
  state: WorkbenchState;
  run(c: Command): void;
  onClose(): void;
}

export function CommandPalette(p: PaletteProps): React.JSX.Element | null {
  const ref = useRef<HTMLDialogElement>(null);
  const t = useT();
  useEffect(() => {
    const d = ref.current;
    if (d === null) return;
    if (p.open && !d.open) d.showModal();
    if (!p.open && d.open) d.close();
  }, [p.open]);
  if (!p.open) return null;
  return (
    <dialog
      ref={ref}
      className="tw-dialog tw-palette"
      aria-label={t('Command palette')}
      onClose={p.onClose}
      data-testid="tw-palette"
    >
      <PaletteSearch {...p} />
    </dialog>
  );
}

/** The query and the list. They mount with the open palette, so each opening starts afresh. */
function PaletteSearch(p: PaletteProps): React.JSX.Element {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const t = useT();
  const items = searchCommands(p.commands, query, (c) => c.enabled(p.state), recent, t);
  const at = Math.min(active, Math.max(0, items.length - 1));
  const choose = (k: number) => {
    const item = items[k];
    if (item === undefined || !item.enabled) return;
    recent.splice(0, recent.length, item.command.id, ...recent.filter((id) => id !== item.command.id));
    p.onClose();
    p.run(item.command);
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive(Math.max(0, Math.min(at + 1, items.length - 1)));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(Math.max(at - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      choose(at);
    }
  };
  const optionId = (c: Command) => `tw-palette-${c.id.replace(/[^\w-]/g, '-')}`;
  return (
    <>
      <input
        role="combobox"
        aria-label={t('Command')}
        aria-expanded="true"
        aria-controls="tw-palette-list"
        aria-autocomplete="list"
        aria-activedescendant={items[at] === undefined ? undefined : optionId(items[at].command)}
        autoFocus
        autoComplete="off"
        spellCheck={false}
        placeholder={t('Type a command')}
        data-testid="tw-palette-input"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      <ul id="tw-palette-list" role="listbox" aria-label={t('Commands')} className="tw-palette-list">
        {items.map((item, k) => (
          <li
            key={item.command.id}
            id={optionId(item.command)}
            role="option"
            aria-selected={k === at}
            aria-disabled={!item.enabled}
            data-command={item.command.id}
            className={`tw-palette-item${k === at ? ' tw-palette-active' : ''}${item.enabled ? '' : ' tw-palette-off'}`}
            onMouseMove={() => setActive(k)}
            onClick={() => choose(k)}
          >
            <span>{item.text}</span>
            {!item.enabled && <span className="tw-muted"> — {t('not available now')}</span>}
            {item.command.shortcut !== undefined && <kbd>{item.command.shortcut}</kbd>}
          </li>
        ))}
      </ul>
      {items.length === 0 && <p className="tw-muted tw-palette-empty">{t('No command matches.')}</p>}
    </>
  );
}
