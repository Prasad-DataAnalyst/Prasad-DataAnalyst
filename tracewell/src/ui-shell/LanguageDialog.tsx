/**
 * View › Language… (UI-09, decision D-29): the interface's language, kept with the other interface
 * preferences. Each language is named in its own language and marked as such for assistive
 * technology (WCAG 2.2 3.1.2). English is the only translation so far; the two pseudo-languages
 * check that every message is translatable and that the frame mirrors for right-to-left writing.
 */
import { useState } from 'react';
import { LOCALES } from './i18n';
import { Modal } from './LayoutDialogs';
import { useT } from './store';

export function LanguageDialog(p: {
  open: boolean;
  locale: string;
  onApply(id: string): void;
  onClose(): void;
}): React.JSX.Element | null {
  const t = useT();
  return (
    <Modal open={p.open} title={t('Language')} testId="tw-language-dialog" onClose={p.onClose}>
      <LanguageForm {...p} />
    </Modal>
  );
}

/** The form, mounted with the open dialog so it starts from the language in use. */
function LanguageForm(p: { locale: string; onApply(id: string): void; onClose(): void }): React.JSX.Element {
  const t = useT();
  const [chosen, setChosen] = useState(p.locale);
  return (
    <form
      method="dialog"
      onSubmit={(e) => {
        e.preventDefault();
        p.onApply(chosen);
        p.onClose();
      }}
    >
      <fieldset className="tw-choices">
        <legend>{t('Language of the interface')}</legend>
        {LOCALES.map((l, i) => (
          <label key={l.id} className="tw-choice">
            <input
              type="radio"
              name="tw-language"
              value={l.id}
              checked={chosen === l.id}
              autoFocus={chosen === l.id || (i === 0 && !LOCALES.some((x) => x.id === chosen))}
              data-testid={`tw-language-${l.id}`}
              onChange={() => setChosen(l.id)}
            />
            <span lang={l.id} dir={l.dir}>
              {l.name}
            </span>
          </label>
        ))}
      </fieldset>
      <p className="tw-hint">
        {t(
          'English is the only translation so far. The two pseudo-languages check that every message can be translated and that the window mirrors for a right-to-left language.',
        )}
      </p>
      <div className="tw-dialog-actions">
        <button type="button" onClick={p.onClose}>
          {t('Cancel')}
        </button>
        <button type="submit" className="tw-primary" data-testid="tw-language-apply">
          {t('Apply')}
        </button>
      </div>
    </form>
  );
}
