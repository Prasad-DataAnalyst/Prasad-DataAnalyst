import { describe, expect, it } from 'vitest';
import type { Command } from './commands';
import { PALETTE_ID, paletteText, searchCommands } from './palette';

const command = (id: string, label: string, menu?: Command['menu'], on = true): Command => ({
  id,
  label,
  ...(menu === undefined ? {} : { menu }),
  enabled: () => on,
  run: () => undefined,
});

const COMMANDS: Command[] = [
  command('file.save', 'Save project', 'file'),
  command('file.conventions', 'Conventions…', 'file'),
  command('edit.undo', 'Undo last change', 'edit', false),
  command('data.convert', 'Convert units…', 'data'),
  command('data.contract', 'Contract…', 'data'),
  command('data.filter', 'Filter…', 'data'),
  command(PALETTE_ID, 'Command palette…', 'view'),
  command('loose', 'No menu at all'),
];

const ids = (query: string, recent: string[] = []) =>
  searchCommands(COMMANDS, query, (c) => c.enabled({} as never), recent).map((i) => i.command.id);

describe('paletteText', () => {
  it('names a command by its menu and label', () => {
    expect(paletteText(COMMANDS[0] as Command)).toBe('File › Save project');
    expect(paletteText(COMMANDS[7] as Command)).toBe('No menu at all');
  });
});

describe('searchCommands', () => {
  it('lists every command but its own, those that can run first, in menu order', () => {
    expect(ids('')).toEqual([
      'file.save',
      'file.conventions',
      'data.convert',
      'data.contract',
      'data.filter',
      'loose',
      'edit.undo',
    ]);
  });

  it('puts the commands used last first when there is no query', () => {
    expect(ids('', ['data.filter', 'file.conventions']).slice(0, 3)).toEqual([
      'data.filter',
      'file.conventions',
      'file.save',
    ]);
  });

  it('matches every word anywhere in the menu and label, a label that starts with the query first', () => {
    expect(ids('con')).toEqual(['file.conventions', 'data.convert', 'data.contract']);
    expect(ids('contr')).toEqual(['data.contract']);
    expect(ids('data units')).toEqual(['data.convert']);
    expect(ids('change')).toEqual(['edit.undo']);
    expect(ids('nothing like it')).toEqual([]);
  });

  it('marks a command that cannot run now', () => {
    const [undo] = searchCommands(COMMANDS, 'undo', (c) => c.enabled({} as never));
    expect(undo).toMatchObject({ text: 'Edit › Undo last change', enabled: false });
  });
});
