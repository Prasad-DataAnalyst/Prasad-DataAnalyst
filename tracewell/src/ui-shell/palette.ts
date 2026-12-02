/**
 * The command palette's search (UI-06): every command by its menu and its label, matched word by
 * word, the likeliest first. Pure, so the palette and its tests share it.
 */
import type { Command } from './commands';
import { t as translateNow, type Translate } from './i18n';
import { MENUS } from './MenuBar';

/** The palette's own command, which it does not list. */
export const PALETTE_ID = 'view.palette';

export interface PaletteItem {
  command: Command;
  /** How the palette names the command: its menu, then its label (File › Save project). */
  text: string;
  /** Whether it can run now; one that cannot is listed, marked, and never run. */
  enabled: boolean;
}

export function paletteText(c: Command, t: Translate = translateNow): string {
  const menu = MENUS.find((m) => m.id === c.menu)?.label;
  return menu === undefined ? t(c.label) : t('{menu} › {command}', { menu: t(menu), command: t(c.label) });
}

/**
 * The commands a query finds: each word of the query appears in the command's menu and label.
 * Commands that can run come first; then a label that starts with the query, then one with a word
 * that starts with its first word, then the rest; then the order the menus give. With no query,
 * the commands used most recently come first.
 */
export function searchCommands(
  commands: readonly Command[],
  query: string,
  enabled: (c: Command) => boolean,
  recent: readonly string[] = [],
  t: Translate = translateNow,
): PaletteItem[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w !== '');
  const phrase = words.join(' ');
  const rank = (c: Command): number => {
    if (words.length === 0) {
      const r = recent.indexOf(c.id);
      return r < 0 ? recent.length : r;
    }
    const label = t(c.label).toLowerCase();
    if (label.startsWith(phrase)) return 0;
    if (label.split(/[\s/]+/).some((w) => w.startsWith(words[0] as string))) return 1;
    return 2;
  };
  return commands
    .filter((c) => c.id !== PALETTE_ID)
    .map((command, order) => ({ command, text: paletteText(command, t), enabled: enabled(command), order }))
    .filter((i) => words.every((w) => i.text.toLowerCase().includes(w)))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || rank(a.command) - rank(b.command) || a.order - b.order)
    .map(({ command, text, enabled: can }) => ({ command, text, enabled: can }));
}
