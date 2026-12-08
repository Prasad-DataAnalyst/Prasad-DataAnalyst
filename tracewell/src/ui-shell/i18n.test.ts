import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_LOCALE,
  LOCALES,
  currentLocale,
  engineText,
  errorText,
  isLocale,
  localeInfo,
  messageProblem,
  msg,
  placeholdersOf,
  setCurrentLocale,
  t,
  translate,
  translator,
  type LocaleInfo,
} from './i18n';

const en = localeInfo('en');
const accents = localeInfo('en-XA');
const bidi = localeInfo('ar-XB');

describe('messages', () => {
  it('shows English as written, with its values put in and numbers grouped', () => {
    expect(translate(en, 'Save project')).toBe('Save project');
    expect(translate(en, 'Undo entry #{seq} ({action})', { seq: 12, action: 'cell.edit' })).toBe(
      'Undo entry #12 (cell.edit)',
    );
    expect(translate(en, '{rows} rows', { rows: 1234567 })).toBe('1,234,567 rows');
    expect(translate(en, "A layout's name")).toBe("A layout's name");
    // A value left out shows as its placeholder, so the gap is seen rather than hidden.
    expect(translate(en, 'Open {name}')).toBe('Open {name}');
  });

  it('chooses a plural by number, an exact case first, with # for the number', () => {
    const rows = '{count, plural, =0 {No rows} one {# row} other {# rows}}';
    expect(translate(en, rows, { count: 0 })).toBe('No rows');
    expect(translate(en, rows, { count: 1 })).toBe('1 row');
    expect(translate(en, rows, { count: 2500 })).toBe('2,500 rows');
    expect(translate(en, '{n, plural, one {# rule in {pack}} other {# rules in {pack}}}', { n: 3, pack: 'dq' })).toBe(
      '3 rules in dq',
    );
    // The engines number their values.
    expect(translate(en, 'Dataset {0} has no row {1}.', { 0: 'd1', 1: '5' })).toBe('Dataset d1 has no row 5.');
    expect(placeholdersOf('Dataset {0} has no row {1}.')).toEqual(['0', '1']);
    // Outside a plural, # is an ordinary character.
    expect(translate(en, 'Entry #{seq}', { seq: 4 })).toBe('Entry #4');
  });

  it('reads a translation by English message, and shows English for a message it lacks', () => {
    const fr: LocaleInfo = {
      id: 'fr',
      name: 'Français',
      dir: 'ltr',
      formats: 'fr',
      messages: { 'Save project': 'Enregistrer le projet', '{rows} rows': '{rows} lignes', Close: '' },
    };
    expect(translate(fr, 'Save project')).toBe('Enregistrer le projet');
    expect(translate(fr, '{rows} rows', { rows: 1234 }).replace(/\s/g, ' ')).toBe('1 234 lignes');
    expect(translate(fr, 'Open project…')).toBe('Open project…');
    // A message left empty, as the translators' template has them, shows in English.
    expect(translate(fr, 'Close')).toBe('Close');
  });

  it('refuses what the format does not know, and shows such a message as written', () => {
    expect(messageProblem('Save project')).toBeNull();
    expect(messageProblem('{count, plural, one {# row} other {# rows}}')).toBeNull();
    expect(messageProblem('Close }')).toMatch(/unmatched "}"/);
    expect(messageProblem('{count, select, a {x} other {y}}')).toMatch(/only "plural"/);
    expect(messageProblem('{count, plural, one {# row}}')).toMatch(/"other" case/);
    expect(messageProblem('{ }')).toMatch(/placeholder name/);
    expect(translate(en, 'Close }')).toBe('Close }');
  });

  it('lists the placeholders a message uses, in plurals too', () => {
    expect(placeholdersOf('{n, plural, one {# rule in {pack}} other {# rules in {pack}}} by {who}')).toEqual([
      'n',
      'pack',
      'who',
    ]);
    expect(placeholdersOf('Save project')).toEqual([]);
  });

  it('marks a message for translators without changing it', () => {
    expect(msg('Undo last change…')).toBe('Undo last change…');
  });
});

describe('pseudo-locales', () => {
  it('accents and lengthens the text in brackets, and leaves values as they are', () => {
    expect(translate(accents, 'File')).toBe('[Ƒîîļéé]');
    expect(translate(accents, 'Open {name}', { name: 'wells.csv' })).toBe('[ÖÖþééñ wells.csv]');
    expect(translate(accents, '{count, plural, one {# row} other {# rows}}', { count: 2 })).toBe('[2 ŕööŵš]');
    // The marks of a sentence's parts still work.
    expect(translate(accents, 'Read <b>this</b>')).toBe('[Ŕééááð <b>ţĥîîš</b>]');
  });

  it('sets the text right to left, and leaves values as they are', () => {
    expect(bidi.dir).toBe('rtl');
    expect(translate(bidi, 'Open {name}', { name: 'wells.csv' })).toBe('\u202eOpen \u202cwells.csv');
  });
});

describe('the engines’ messages', () => {
  const row = { template: 'Dataset {0} has no row {1}.', values: ['d1', '1234'] };

  it('are translated from their template, with each value as the engine wrote it', () => {
    expect(engineText('Dataset d1 has no row 1234.', row, translator(en))).toBe('Dataset d1 has no row 1234.');
    // The number is not grouped: it is a value as written, such as a row or an EPSG code.
    expect(engineText('Dataset d1 has no row 1234.', row, translator(accents))).toBe(
      '[Ðááţáášééţ d1 ĥááš ñöö ŕööŵ 1234.]',
    );
    const fr: LocaleInfo = {
      ...en,
      id: 'fr',
      formats: 'fr',
      messages: { 'Dataset {0} has no row {1}.': 'Le jeu {0} n’a pas de ligne {1}.' },
    };
    expect(engineText('Dataset d1 has no row 1234.', row, translator(fr))).toBe('Le jeu d1 n’a pas de ligne 1234.');
  });

  it('translate a part written with tx before it fills its place', () => {
    const nested = {
      template: 'Keep rows where {0}',
      values: [{ template: '{0} is empty', values: ['rate'] }],
    };
    expect(engineText('Keep rows where rate is empty', nested, translator(en))).toBe('Keep rows where rate is empty');
    const fr: LocaleInfo = {
      ...en,
      id: 'fr',
      formats: 'fr',
      messages: { 'Keep rows where {0}': 'Garder les lignes où {0}', '{0} is empty': '{0} est vide' },
    };
    expect(engineText('Keep rows where rate is empty', nested, translator(fr))).toBe(
      'Garder les lignes où rate est vide',
    );
    // A part the format cannot read shows the whole message as written.
    const broken = { template: 'Keep rows where {0}', values: [{ template: 'Close }', values: [] }] };
    expect(engineText('As written', broken, translator(fr))).toBe('As written');
  });

  it('show as written when the engine sent no template, or one the format cannot read', () => {
    expect(engineText('Plain text.', undefined, translator(accents))).toBe('Plain text.');
    expect(engineText('Close }', { template: 'Close }', values: [] }, translator(accents))).toBe('Close }');
  });

  it('translate an error’s message and fix each on its own', () => {
    const error = {
      message: 'Plain text.',
      fix: 'Choose a listed dataset.',
      fixText: { template: 'Choose a listed dataset.', values: [] },
    };
    expect(errorText(error, translator(accents))).toEqual({
      message: 'Plain text.',
      fix: '[Çĥööööšéé áá ļîîšţééð ðááţáášééţ.]',
    });
  });
});

describe('the language in use', () => {
  afterEach(() => {
    setCurrentLocale(DEFAULT_LOCALE);
  });

  it('starts in English, and an unknown language falls back to it', () => {
    expect(currentLocale().id).toBe('en');
    expect(localeInfo('xx').id).toBe('en');
    expect(isLocale('ar-XB')).toBe(true);
    expect(isLocale('xx')).toBe(false);
    expect(isLocale(7)).toBe(false);
    expect(LOCALES.map((l) => l.id)).toEqual(['en', 'en-XA', 'ar-XB']);
  });

  it('translates outside the components in the language set', () => {
    expect(t('File')).toBe('File');
    setCurrentLocale('en-XA');
    expect(t('File')).toBe('[Ƒîîļéé]');
  });
});
