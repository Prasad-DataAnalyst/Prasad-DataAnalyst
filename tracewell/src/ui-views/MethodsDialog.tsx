/**
 * Help › Calculation methods… (FR-PRC-05, SAD decision D-42): the register of the methods the
 * engine computes with, as the engine gives it (listMethods), by category: each method's formula,
 * the range it applies to, its sources, where the product uses it and its reference cases, with
 * the register's version and the SHA-256 of its file. The register's own texts are shown in the
 * language in use; its sources and figures as written.
 */
import type { EngineClient } from '@tw/engine-api';
import { METHOD_CATEGORIES, type CalculationMethod, type MethodRegister } from '@tw/model';
import { useT } from '@tw/ui-shell';
import { ErrorNote, Modal } from './common';
import { useEngineQuery } from './hooks';
import { CATEGORY_TEXT, caseInput, caseTolerance, expectedLines } from './methods-format';
import { TID } from './testids';

function MethodEntry(p: { method: CalculationMethod }): React.JSX.Element {
  const t = useT();
  const m = p.method;
  return (
    <details className="tw-calc-method" data-testid={TID.method(m.id)}>
      <summary>
        <strong>{t(m.name)}</strong> <span className="tw-mono tw-muted">{m.requirements.join(', ')}</span>
      </summary>
      <p>{t(m.description)}</p>
      <dl className="tw-kv">
        <dt>{t('Formula')}</dt>
        <dd>{t(m.formula)}</dd>
        <dt>{t('Range and accuracy')}</dt>
        <dd>{t(m.applicability)}</dd>
        <dt>{t('Sources')}</dt>
        <dd>
          <ul className="tw-calc-method-list">
            {m.sources.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ul>
        </dd>
        <dt>{t('Used by')}</dt>
        <dd>
          <ul className="tw-calc-method-list">
            {m.usedBy.map((u) => (
              <li key={u}>{t(u)}</li>
            ))}
          </ul>
        </dd>
      </dl>
      <table className="tw-table tw-calc-method-cases">
        <caption>{t('Reference cases')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('Case')}</th>
            <th scope="col">{t('Expected')}</th>
            <th scope="col">{t('Tolerance')}</th>
          </tr>
        </thead>
        <tbody>
          {m.cases.map((c, i) => (
            <tr key={i}>
              <td>
                {t(c.title)}
                <div className="tw-muted">{c.source}</div>
                <details>
                  <summary>{c.kind === 'function' ? t('Input') : t('File and settings')}</summary>
                  <pre className="tw-calc-method-input">{caseInput(c)}</pre>
                </details>
              </td>
              <td className="tw-mono">
                {expectedLines(c, t).map((line, k) => (
                  <div key={k}>{line}</div>
                ))}
              </td>
              <td>{caseTolerance(c, t) ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

export function MethodsDialog(p: { engine: EngineClient; onClose(): void }): React.JSX.Element {
  const t = useT();
  const query = useEngineQuery<MethodRegister>(p.engine, 'methods', () => p.engine.listMethods(), []);
  const register = query.data;
  return (
    <Modal
      title={t('Calculation methods')}
      testId={TID.methodsDialog}
      wide
      onClose={p.onClose}
      actions={
        <button type="button" className="tw-primary" autoFocus onClick={p.onClose}>
          {t('Close')}
        </button>
      }
    >
      <ErrorNote error={query.error} />
      {register === null ? (
        query.loading && <p className="tw-muted">{t('Reading the register…')}</p>
      ) : (
        <>
          <p>{t(register.basis)}</p>
          <p className="tw-muted" data-testid={TID.methodsVersion}>
            {t('Register {version}, SHA-256 {sha256}', { version: register.version, sha256: register.sha256 })}
          </p>
          {METHOD_CATEGORIES.map((category) => {
            const methods = register.methods.filter((m) => m.category === category);
            if (methods.length === 0) return null;
            return (
              <section key={category} className="tw-calc-method-category">
                <h3>{t(CATEGORY_TEXT[category])}</h3>
                {methods.map((m) => (
                  <MethodEntry key={m.id} method={m} />
                ))}
              </section>
            );
          })}
        </>
      )}
    </Modal>
  );
}
