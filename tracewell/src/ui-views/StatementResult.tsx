/**
 * Emissions statements on the screen (SAD decision D-57): every cargo with what it comes to or what
 * keeps it from a statement, which of them are to be stated, and the figures of one of them as its
 * document has them, to the same decimals. The document also says where each figure comes from, the
 * factors and warming potentials that were followed and what is left out.
 */
import type { EngineClient } from '@tw/engine-api';
import {
  CARGO_DETAILS,
  listedStages,
  type CargoFigures,
  type CargoStatement,
  type ColumnId,
  type EmissionFactorList,
  type EmissionGas,
  type EmissionSource,
  type EmissionStage,
  type EmissionStatements,
  type RowId,
  type StatedSource,
  type TableSchema,
} from '@tw/model';
import { formatCell, formatCount, msg, useT, type Translate } from '@tw/ui-shell';
import { Scroller, showCell } from './common';
import { valueFigure } from './compare-format';
import { PLACE_LABELS, begun } from './emission-form';
import { useEngineQuery } from './hooks';
import {
  DETAIL_LABELS,
  chooseCargo,
  gapColumn,
  namedTwice,
  statedCargoes,
  sumOf,
  type StatedCargo,
  type StatementForm,
} from './statement-form';
import { TID } from './testids';

const STAGE_LABELS: Readonly<Record<EmissionStage, string>> = {
  production: PLACE_LABELS.production,
  transmission: PLACE_LABELS.transmission,
  liquefaction: PLACE_LABELS.liquefaction,
  before_loading: PLACE_LABELS.before_loading,
  shipping: msg('Shipping'),
};

const GAS_NAMES: Readonly<Record<EmissionGas, string>> = {
  co2: msg('CO₂'),
  ch4: msg('Methane'),
  n2o: msg('Nitrous oxide'),
  co2e: msg('CO₂ equivalent'),
  ch4_of_co2e: msg('Methane that the CO₂ equivalent holds'),
};

/** Energies to the whole MMBtu, CO₂ equivalents and shares to the tenth, the rest to three digits, as in the document. */
const whole = (x: number) => valueFigure(x, 0);
const tenth = (x: number) => valueFigure(x, 1);
const three = (x: number) => valueFigure(x, 3);
const orNone = (x: number | null, text: (x: number) => string) => (x === null ? '' : text(x));

export function StatementResult(p: {
  engine: EngineClient;
  made: EmissionStatements;
  schema: TableSchema;
  form: StatementForm;
  shown: RowId | null;
  onShow(row: RowId): void;
  onChoose(without: RowId[]): void;
}): React.JSX.Element {
  const t = useT();
  const { made, form } = p;
  const cargoes = made.cargoes.filter((c): c is StatedCargo => c.figures !== null);
  const chosen = statedCargoes(form, made);
  const lacking = made.cargoes.length - cargoes.length;
  const sum = sumOf(chosen);
  const twice = namedTwice(chosen);
  const gained = chosen.filter((c) => c.figures.gained);
  const shown = cargoes.find((c) => c.row === p.shown) ?? cargoes[0];
  return (
    <section className="tw-report-result" aria-label={t('Statements')}>
      <h3 className="tw-report-title">{t('Cargoes')}</h3>
      <ul className="tw-statement-summary" data-testid={TID.statementsSummary} aria-live="polite">
        <li>
          {t('{stated} of {count, plural, one {# cargo has} other {# cargoes have}} all the values of a statement.', {
            stated: formatCount(cargoes.length),
            count: made.cargoes.length,
          })}
          {lacking > 0 &&
            ` ${t('{count, plural, one {The other one gets} other {The other # get}} none until what is named below is put right.', { count: lacking })}`}
        </li>
        {chosen.length > 0 && (
          <li>
            {t(
              'The {count, plural, one {statement} other {# statements}} chosen {count, plural, one {comes} other {come}} to {co2e} t of CO₂ equivalent for {energy} MMBtu delivered: {intensity} kg for each MMBtu.',
              {
                count: chosen.length,
                co2e: tenth(sum.co2e),
                energy: whole(sum.energy),
                intensity: three(sum.intensity),
              },
            )}
          </li>
        )}
        {twice[0] !== undefined && (
          <li>
            {t(
              '{count, plural, one {# cargo is} other {# cargoes are}} named by several rows, each of which gets a statement: the first is {cargo}, in rows {rows}. Exclude a row that was sent twice, in Data › Exclude rows…',
              { count: twice.length, cargo: twice[0].cargo, rows: twice[0].rows.map((r) => r + 1).join(', ') },
            )}
          </li>
        )}
        {gained[0] !== undefined && (
          <li>
            {t(
              '{count, plural, one {# cargo} other {# cargoes}} delivered more energy than was loaded, which no voyage does: the first is {cargo}. Look at both energies before you state it.',
              { count: gained.length, cargo: gained[0].cargo },
            )}
          </li>
        )}
      </ul>
      {cargoes.length > 0 && (
        <div className="tw-statement-choice">
          <button type="button" data-testid={TID.statementsChoose('all')} onClick={() => p.onChoose([])}>
            {t('Choose all')}
          </button>
          <button
            type="button"
            data-testid={TID.statementsChoose('none')}
            onClick={() => p.onChoose(cargoes.map((c) => c.row))}
          >
            {t('Choose none')}
          </button>
        </div>
      )}
      <Cargoes {...p} shown={shown?.row ?? null} />
      {shown !== undefined && <Statement engine={p.engine} made={made} cargo={shown} />}
    </section>
  );
}

/** Every cargo: what it comes to, or what it lacks and the way to the cell. */
function Cargoes(p: {
  made: EmissionStatements;
  schema: TableSchema;
  form: StatementForm;
  shown: RowId | null;
  onShow(row: RowId): void;
  onChoose(without: RowId[]): void;
}): React.JSX.Element {
  const t = useT();
  const { made, form } = p;
  return (
    <Scroller label={t('Table of the cargoes')}>
      <table className="tw-table tw-statement-cargoes" data-testid={TID.statementsCargoes} aria-label={t('Cargoes')}>
        <thead>
          <tr>
            <th scope="col">{t('Statement')}</th>
            <th scope="col">{t('Cargo')}</th>
            <th scope="col" className="tw-num">
              {t('Row')}
            </th>
            <th scope="col" className="tw-num">
              {t('MMBtu delivered')}
            </th>
            <th scope="col" className="tw-num">
              {t('t CO₂e')}
            </th>
            <th scope="col" className="tw-num">
              {t('kg CO₂e/MMBtu')}
            </th>
            <th scope="col" className="tw-num">
              {t('t CH₄')}
            </th>
            <th scope="col" className="tw-num">
              {t('On secondary data')}
            </th>
          </tr>
        </thead>
        <tbody>
          {made.cargoes.map((c) => (
            <tr key={c.row} data-testid={TID.statementsCargo(c.row)}>
              <td>
                {/* The label around the box is its 24-pixel target (WCAG 2.2 2.5.8). */}
                <label className="tw-check-target">
                  <input
                    type="checkbox"
                    aria-label={t('Statement of {cargo}', { cargo: nameOf(c, t) })}
                    disabled={c.figures === null}
                    checked={c.figures !== null && !form.without.includes(c.row)}
                    onChange={(e) => p.onChoose(chooseCargo(form, c.row, e.target.checked))}
                  />
                </label>
              </td>
              <th scope="row">
                {c.figures === null ? (
                  nameOf(c, t)
                ) : (
                  <button
                    type="button"
                    className="tw-link"
                    aria-label={t('Show the figures of {cargo}', { cargo: nameOf(c, t) })}
                    aria-current={p.shown === c.row ? 'true' : undefined}
                    onClick={() => p.onShow(c.row)}
                  >
                    {c.cargo}
                  </button>
                )}
              </th>
              <td className="tw-num">{c.row + 1}</td>
              {c.figures === null ? (
                <td colSpan={5}>
                  <GapCell made={made} cargo={c} schema={p.schema} />
                </td>
              ) : (
                <>
                  <td className="tw-num">
                    {whole(c.figures.energy)}
                    {c.figures.gained && <span className="tw-compare-note">{t('more than was loaded')}</span>}
                  </td>
                  <td className="tw-num">{tenth(c.figures.co2e)}</td>
                  <td className="tw-num">{three(c.figures.intensity)}</td>
                  <td className="tw-num">{c.figures.ch4 === null ? t('not given') : three(c.figures.ch4)}</td>
                  <td className="tw-num">{orNone(c.figures.secondary, (x) => `${tenth(x)} %`)}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </Scroller>
  );
}

const nameOf = (c: CargoStatement, t: Translate) => (c.cargo === '' ? t('row {n}', { n: c.row + 1 }) : c.cargo);

/** What keeps a cargo from a statement, and the way to the cell at fault. */
function GapCell(p: {
  made: EmissionStatements;
  cargo: CargoStatement;
  schema: TableSchema;
}): React.JSX.Element | null {
  const t = useT();
  const { made, cargo, schema } = p;
  const { gap } = cargo;
  if (gap === null) return null;
  const at: ColumnId | null = gapColumn(made, gap.column, schema);
  return (
    <span className="tw-statement-gap">
      <span>
        {gap.reason === 'missing'
          ? t('No value in {column}.', { column: gap.column })
          : t('{value} in {column} cannot be.', { value: formatCell(gap.value ?? null, 'number'), column: gap.column })}
      </span>
      <button type="button" onClick={() => showCell(made.datasetId, cargo.row, at)}>
        {t('Show the cell')}
      </button>
    </span>
  );
}

/** The figures of one cargo, as its document has them. */
function Statement(p: { engine: EngineClient; made: EmissionStatements; cargo: StatedCargo }): React.JSX.Element {
  const t = useT();
  const { engine, made, cargo } = p;
  const f = cargo.figures;
  const given = CARGO_DETAILS.filter((d) => made.settings.details[d] !== undefined);
  return (
    <section data-testid={TID.statementsShown} aria-label={t('Statement of {cargo}', { cargo: cargo.cargo })}>
      <h3 className="tw-report-title">{t('Statement of {cargo}', { cargo: cargo.cargo })}</h3>
      {given.length > 0 && (
        <p className="tw-muted">
          {given
            .map((d) => t('{what}: {value}', { what: t(DETAIL_LABELS[d]), value: cargo.details[d] ?? t('not given') }))
            .join(' · ')}
        </p>
      )}
      {f.gained && (
        <div className="tw-warning-note" role="note">
          {t(
            'By these figures more energy was delivered than was loaded, which no voyage does. The statement says so.',
          )}
        </div>
      )}
      <dl className="tw-kv tw-statement-totals" data-testid={TID.statementsTotals}>
        <dt>{t('Emissions until delivery')}</dt>
        <dd>
          {t('{co2e} t of CO₂ equivalent, {intensity} kg for each of {energy} MMBtu delivered', {
            co2e: tenth(f.co2e),
            intensity: three(f.intensity),
            energy: whole(f.energy),
          })}
        </dd>
        <dt>{t('Methane in them')}</dt>
        <dd>{methaneText(f, t)}</dd>
        <dt>{t('On secondary data')}</dt>
        <dd>
          {f.secondary === null
            ? t('nothing was emitted')
            : t('{share} % of the CO₂ equivalent', { share: tenth(f.secondary) })}
        </dd>
      </dl>
      <Stages made={made} cargo={cargo} />
      <Sources engine={engine} made={made} cargo={cargo} />
      <Changes cargo={cargo} />
      <p className="tw-hint">
        {t(
          'Its PDF also says where each figure comes from, which emission factors and warming potentials were followed, and what is not included. No independent party has verified it.',
        )}
      </p>
    </section>
  );
}

/** The methane among the emissions, with its share of the LNG when a column states the mass. */
function methaneText({ ch4, ch4Intensity, ch4Share }: CargoFigures, t: Translate): string {
  if (ch4 === null || ch4Intensity === null) return t('not given: a source leaves open how much there was');
  const given = { ch4: three(ch4), intensity: valueFigure(ch4Intensity, 4) };
  return ch4Share === null
    ? t('{ch4} t, {intensity} kg for each MMBtu delivered', given)
    : t('{ch4} t, {intensity} kg for each MMBtu delivered, {share} % of the LNG delivered by mass', {
        ...given,
        share: three(ch4Share),
      });
}

/** What each stage of the chain emitted; one without a source is not included. */
function Stages(p: { made: EmissionStatements; cargo: StatedCargo }): React.JSX.Element {
  const t = useT();
  const f = p.cargo.figures;
  const title = t('By stage of the chain');
  const share = (x: number | null) => <td className="tw-num">{orNone(x, (s) => `${tenth(s)} %`)}</td>;
  const methane = (x: number | null) => <td className="tw-num">{x === null ? t('not given') : three(x)}</td>;
  return (
    <>
      <h4 className="tw-prop-subtitle">{title}</h4>
      <Scroller label={t('Table of the stages')}>
        <table className="tw-table" data-testid={TID.statementsStages} aria-label={title}>
          <thead>
            <tr>
              <th scope="col">{t('Stage')}</th>
              <th scope="col" className="tw-num">
                {t('t CO₂e')}
              </th>
              <th scope="col" className="tw-num">
                {t('kg CO₂e/MMBtu')}
              </th>
              <th scope="col" className="tw-num">
                {t('t CH₄')}
              </th>
              <th scope="col" className="tw-num">
                {t('Shrinkage factor')}
              </th>
              <th scope="col" className="tw-num">
                {t('On secondary data')}
              </th>
            </tr>
          </thead>
          <tbody>
            {listedStages(f, p.made.emissions.sources).map((stage) => {
              const x = f.stages.find((s) => s.stage === stage);
              const shrinkage = stage === 'transmission' || stage === 'liquefaction' ? f.shrinkage[stage] : null;
              return (
                <tr key={stage}>
                  <th scope="row">{t(STAGE_LABELS[stage])}</th>
                  {x === undefined ? (
                    <td colSpan={3}>{t('not included')}</td>
                  ) : (
                    <>
                      <td className="tw-num">{tenth(x.co2e)}</td>
                      <td className="tw-num">{three(x.intensity)}</td>
                      {methane(x.ch4)}
                    </>
                  )}
                  <td className="tw-num">{orNone(shrinkage, (s) => valueFigure(s, 4))}</td>
                  {share(x?.secondary ?? null)}
                </tr>
              );
            })}
            <tr className="tw-statement-sum">
              <th scope="row">{t('Total')}</th>
              <td className="tw-num">{tenth(f.co2e)}</td>
              <td className="tw-num">{three(f.intensity)}</td>
              {methane(f.ch4)}
              <td />
              {share(f.secondary)}
            </tr>
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** A source's amount for the cargo, and the energy that a figure for each unit of energy is for. */
function amountText(x: EmissionSource, { amount, energy, blank }: StatedSource, t: Translate): string {
  if (blank) return t('none: the cell is empty');
  if (energy === null) return t('{amount} t', { amount: three(amount) });
  const given = {
    amount: valueFigure(amount, 4),
    unit: 'gas' in x && x.gas === 'co2e' ? 'kg CO₂e/MMBtu' : 'kg/MMBtu',
    energy: whole(energy),
  };
  return 'gas' in x && x.per === 'leaving'
    ? t('{amount} {unit} of the {energy} MMBtu that left the stage', given)
    : t('{amount} {unit} of the {energy} MMBtu delivered', given);
}

/** What was burned and emitted, source by source, in the order of the step. */
function Sources(p: { engine: EngineClient; made: EmissionStatements; cargo: StatedCargo }): React.JSX.Element {
  const t = useT();
  const { engine, made } = p;
  const list = useEngineQuery<EmissionFactorList>(
    engine,
    'emission-factors',
    () => engine.listEmissionFactors(),
    [],
  ).data;
  const title = t('What was burned and emitted');
  const what = (x: EmissionSource) =>
    'fuel' in x ? begun(t(list?.fuels.find((f) => f.id === x.fuel)?.name ?? x.fuel)) : t(GAS_NAMES[x.gas]);
  const figure = (x: number | null, text: (x: number) => string) => <td className="tw-num">{orNone(x, text)}</td>;
  return (
    <>
      <h4 className="tw-prop-subtitle">{title}</h4>
      <Scroller label={t('Table of the sources')}>
        <table className="tw-table" data-testid={TID.statementsSources} aria-label={title}>
          <thead>
            <tr>
              <th scope="col" className="tw-num">
                {t('No.')}
              </th>
              <th scope="col">{t('Where')}</th>
              <th scope="col">{t('What')}</th>
              <th scope="col">{t('Amount')}</th>
              <th scope="col" className="tw-num">
                {t('t CO₂')}
              </th>
              <th scope="col" className="tw-num">
                {t('t CH₄')}
              </th>
              <th scope="col" className="tw-num">
                {t('t N₂O')}
              </th>
              <th scope="col" className="tw-num">
                {t('t CO₂e')}
              </th>
            </tr>
          </thead>
          <tbody>
            {p.cargo.figures.sources.map((s, i) => {
              const x = made.emissions.sources[i];
              return x === undefined ? null : (
                <tr key={i}>
                  <td className="tw-num">{i + 1}</td>
                  <td>{t(PLACE_LABELS[x.place])}</td>
                  <td>{what(x)}</td>
                  <td>{amountText(x, s, t)}</td>
                  {figure(s.co2, tenth)}
                  {figure(s.ch4, three)}
                  {figure(s.n2o, three)}
                  <td className="tw-num">{s.co2e === null ? t('already counted') : tenth(s.co2e)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Scroller>
    </>
  );
}

/** The cells behind the statement that were changed by hand, which its document lists too. */
function Changes(p: { cargo: StatedCargo }): React.JSX.Element {
  const t = useT();
  const { changes } = p.cargo;
  const title = t('Values changed by hand');
  return (
    <>
      <h4 className="tw-prop-subtitle">{title}</h4>
      {changes.length === 0 ? (
        <p className="tw-muted">{t('No value behind this statement was changed by hand.')}</p>
      ) : (
        <Scroller label={t('Table of the changes')}>
          <table className="tw-table" data-testid={TID.statementsChanges} aria-label={title}>
            <thead>
              <tr>
                <th scope="col">{t('Column')}</th>
                <th scope="col" className="tw-num">
                  {t('Log entry')}
                </th>
                <th scope="col">{t('Reason')}</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((c, i) => (
                <tr key={i}>
                  <th scope="row">{c.column}</th>
                  <td className="tw-num">{c.seq}</td>
                  <td>{c.reason ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroller>
      )}
    </>
  );
}
